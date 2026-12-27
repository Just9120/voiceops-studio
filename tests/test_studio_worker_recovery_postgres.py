"""Real row locking in an owned synthetic schema; no external services called."""
import os
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import text
from sqlalchemy.orm import Session

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))


def test_expired_sweep_is_bounded_skip_locked_and_transactional():
    from studio_api.db import Base, engine
    from studio_api import models as m
    from studio_api.worker_recovery import recover_expired_worker_jobs
    if engine.dialect.name != "postgresql":
        if os.environ.get("CI") == "true":
            pytest.fail("PostgreSQL recovery contract is required in CI")
        pytest.skip("PostgreSQL row locking is verified by required Linux CI")
    assert engine.url.host in {"127.0.0.1", "localhost"} and engine.url.database == "studio_test"
    schema = "worker_recovery_" + uuid.uuid4().hex
    isolated = engine.execution_options(schema_translate_map={None: schema})
    with engine.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))
    try:
        Base.metadata.create_all(isolated)
        now = datetime.now(timezone.utc)
        with Session(isolated) as db:
            user = m.User(email=f"{schema}@example.test", role=m.UserRole.admin, status=m.UserStatus.active)
            db.add(user); db.flush()
            project = m.Project(owner_user_id=user.id, title="Synthetic worker recovery")
            db.add(project); db.flush()
            jobs = [m.TranscriptionJob(project_id=project.id, owner_user_id=user.id,
                        status=m.JobStatus.processing, lease_owner_id="old-worker", lease_generation=1,
                        lease_expires_at=now + timedelta(seconds=60 if index == 2 else -60),
                        cancel_requested_at=now, attempt_count=1) for index in range(3)]
            db.add_all(jobs); db.flush()
            ids = [job.id for job in jobs]
            db.commit()
        with Session(isolated) as first, Session(isolated) as second:
            assert recover_expired_worker_jobs(first, now=now, limit=1) == 1
            # First keeps its row lock; a second worker must skip it, not wait
            # or recover the same generation. Each pass remains bounded.
            second.execute(text("SET LOCAL lock_timeout = '1s'"))
            assert recover_expired_worker_jobs(second, now=now, limit=1) == 1
            second.commit()
            first.rollback()
            assert recover_expired_worker_jobs(second, now=now, limit=10) == 1
            second.commit()
            rows = [second.get(m.TranscriptionJob, job_id) for job_id in ids]
            assert [job.status for job in rows] == [m.JobStatus.cancelled, m.JobStatus.cancelled, m.JobStatus.processing]
            assert all(job.lease_owner_id is None and job.lease_expires_at is None for job in rows[:2])
            assert rows[2].lease_owner_id == "old-worker" and rows[2].lease_generation == 1
    finally:
        with engine.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))

@pytest.mark.parametrize("zone", ["UTC", "Europe/Moscow"])
def test_source_cleanup_serializes_audio_admission_and_honors_live_lease(zone):
    from studio_api import models as m
    from studio_api.audio_preparation_service import claim_next_audio_preparation_job, create_audio_preparation_job
    from studio_api.db import Base, engine
    from studio_api.source_deletion import mark_one_expired_source_for_cleanup, mark_one_fully_exported_source_for_cleanup

    if engine.dialect.name != "postgresql":
        if os.environ.get("CI") == "true":
            pytest.fail("PostgreSQL source cleanup contract is required in CI")
        pytest.skip("Row locking needs the isolated PostgreSQL test service")
    assert engine.url.host in {"127.0.0.1", "localhost"} and engine.url.database == "studio_test"
    schema = "source_cleanup_" + uuid.uuid4().hex
    isolated = engine.execution_options(schema_translate_map={None: schema})
    with engine.begin() as connection:
        connection.execute(text(f'CREATE SCHEMA "{schema}"'))

    def set_zone(db):
        db.execute(text("SELECT set_config('TimeZone', :zone, true)"), {"zone": zone})
        assert db.scalar(text("SHOW TimeZone")) == zone

    try:
        Base.metadata.create_all(isolated)
        now = datetime.now(timezone.utc)
        with Session(isolated) as db:
            user = m.User(email=f"{schema}@example.test")
            db.add(user)
            db.flush()
            project = m.Project(owner_user_id=user.id, title="Shared source")
            db.add(project)
            db.flush()
            source = m.Source(
                project_id=project.id, source_type=m.SourceType.local_upload,
                original_filename="synthetic.wav", mime_type="audio/wav", size_bytes=10,
                upload_status=m.SourceUploadStatus.uploaded, s3_bucket="private", s3_object_key="synthetic",
                result_cleanup_policy="after_result", uploaded_at=now - timedelta(days=3),
                expires_at=now + timedelta(seconds=5),
            )
            job = m.TranscriptionJob(project_id=project.id, owner_user_id=user.id, status=m.JobStatus.completed)
            db.add_all([source, job])
            db.flush()
            relation = m.TranscriptionJobSource(job_id=job.id, source_id=source.id, position=0)
            db.add(relation)
            db.flush()
            db.add(m.TranscriptionJobOutput(
                job_id=job.id, job_source_id=relation.id, document_id="synthetic-doc",
                output_kind="google_docs_transcript", web_view_url="https://docs.google.com/document/d/synthetic-doc/edit",
                output_drive_folder_id="folder", transcript_standard="transcript_doc",
                document_character_count=10, document_created_at=now, persisted_at=now, lease_generation=1,
            ))
            user_id, project_id, source_id = user.id, project.id, source.id
            db.commit()

        with Session(isolated) as admission, Session(isolated) as cleanup:
            set_zone(admission)
            audio = create_audio_preparation_job(
                admission, owner_user_id=user_id, project_id=project_id, title="Audio",
                source_ids=[source_id], ephemeral_source_ids=set(), manual_order=False,
                options_payload={"preset": "processing_only", "output_format": "wav"},
                output_destination="download", output_folder=None, now=now,
            )
            audio_id = audio.id
            set_zone(cleanup)
            assert not mark_one_fully_exported_source_for_cleanup(cleanup, now=now)
            cleanup.rollback()
            admission.commit()

            set_zone(cleanup)
            assert not mark_one_fully_exported_source_for_cleanup(cleanup, now=now)
            audio = claim_next_audio_preparation_job(
                cleanup, lease_owner_id="synthetic-audio-worker", now=now, lease_ttl=timedelta(minutes=5),
            )
            assert audio.id == audio_id
            cleanup.commit()

            set_zone(cleanup)
            assert cleanup.get(m.AudioPreparationJob, audio_id).lease_expires_at == now + timedelta(minutes=5)
            assert not mark_one_expired_source_for_cleanup(cleanup, now=now + timedelta(seconds=5))
            assert mark_one_expired_source_for_cleanup(cleanup, now=now + timedelta(minutes=5))
            assert cleanup.get(m.Source, source_id).delete_reason == "retention_expired"
            cleanup.commit()
    finally:
        with engine.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{schema}" CASCADE'))
