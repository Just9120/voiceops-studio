from datetime import datetime, timedelta, timezone
import sys
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/studio-api"))


@pytest.fixture
def sqlite_db(monkeypatch):
    monkeypatch.setenv("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")
    from studio_api.config import get_settings

    get_settings.cache_clear()
    from studio_api.db import Base
    import studio_api.models  # noqa

    engine = create_engine("sqlite+pysqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
        Base.metadata.drop_all(engine)
        engine.dispose()


def _owner_project(db):
    from studio_api import models as m

    user = m.User(email="source-deletion@example.com", role=m.UserRole.user, status=m.UserStatus.active)
    db.add(user)
    db.flush()
    project = m.Project(owner_user_id=user.id, title="p")
    db.add(project)
    db.flush()
    return m, user, project


def _local_source(db, m, project, now, *, key="k", bucket="b", status=None, expires_delta=timedelta(hours=1), cleanup_status=None):
    src = m.Source(
        project_id=project.id,
        source_type=m.SourceType.local_upload,
        original_filename=f"{key}.mp3",
        s3_bucket=bucket,
        s3_object_key=key,
        upload_status=status or m.SourceUploadStatus.uploaded,
        uploaded_at=now,
        expires_at=now + expires_delta if expires_delta is not None else None,
        storage_cleanup_status=cleanup_status or m.SourceStorageCleanupStatus.not_requested,
    )
    db.add(src)
    db.flush()
    return src


def test_selected_preview_is_subset_bound_and_rechecks_active_jobs(sqlite_db):
    from studio_api.source_deletion import bulk_source_deletion_preview
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    selected = _local_source(sqlite_db, m, project, now, key="selected")
    untouched = _local_source(sqlite_db, m, project, now, key="untouched")
    sqlite_db.commit()
    subset = bulk_source_deletion_preview(sqlite_db, owner_user_id=user.id, project_id=project.id, now=now, source_ids=[selected.id])
    whole = bulk_source_deletion_preview(sqlite_db, owner_user_id=user.id, project_id=project.id, now=now)
    assert subset.eligible_ids == (selected.id,)
    assert subset.preview_token != whole.preview_token
    assert subset.payload()["listed_count"] == 1
    assert subset.payload()["selection_ids"] == [selected.id]
    assert "selection_ids" not in whole.payload()
    _job_for_source(sqlite_db, m, user, project, selected, status=m.JobStatus.processing)
    sqlite_db.commit()
    changed = bulk_source_deletion_preview(sqlite_db, owner_user_id=user.id, project_id=project.id, now=now, lock_sources=True, source_ids=[selected.id])
    assert changed.eligible_ids == ()
    assert changed.blocked_reasons == {"processing_job_uses_source": 1}
    assert changed.preview_token != subset.preview_token
    assert untouched.deleted_at is None


def test_selected_preview_never_includes_a_different_project_source(sqlite_db):
    from studio_api.source_deletion import bulk_source_deletion_preview
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    foreign_user=m.User(email="foreign-synthetic@example.test", role=m.UserRole.user, status=m.UserStatus.active)
    sqlite_db.add(foreign_user);sqlite_db.flush()
    foreign_project=m.Project(owner_user_id=foreign_user.id,title="foreign")
    sqlite_db.add(foreign_project);sqlite_db.flush()
    foreign=_local_source(sqlite_db,m,foreign_project,now,key="foreign")
    preview=bulk_source_deletion_preview(sqlite_db,owner_user_id=user.id,project_id=project.id,now=now,source_ids=[foreign.id])
    assert preview.eligible_ids == () and preview.payload()["listed_count"] == 0
    assert foreign.deleted_at is None


@pytest.mark.parametrize("selection", [[], ["same", "same"], ["x" * 37], list(map(str, range(51)))])
def test_invalid_selection_never_falls_back_to_whole_project(selection):
    from studio_api.source_deletion import validate_bulk_source_selection
    with pytest.raises(ValueError, match="invalid_source_selection"):
        validate_bulk_source_selection(selection)


class FakeStorageSettings:
    source_s3_endpoint_url = "https://r2.test"
    source_s3_region = "auto"
    source_s3_bucket = "persisted-bucket"
    source_s3_access_key_id_file = "transcription-access"
    source_s3_secret_access_key_file = "transcription-secret"
    source_s3_lifecycle_rule_id = "transcription-retention"
    audio_reference_s3_endpoint_url = "https://r2.test"
    audio_reference_s3_region = "auto"
    audio_reference_s3_bucket = "audio-bucket"
    audio_reference_s3_access_key_id_file = "audio-access"
    audio_reference_s3_secret_access_key_file = "audio-secret"
    audio_reference_s3_lifecycle_rule_id = "audio-retention"

    def source_storage_configured(self):
        return True


def _job_for_source(db, m, user, project, src, *, status, relation_status=None, attempt_count=1):
    job = m.TranscriptionJob(project_id=project.id, owner_user_id=user.id, status=status, provider="elevenlabs", provider_credential_id="cred", output_drive_folder_id="folder", attempt_count=attempt_count)
    if status == m.JobStatus.processing:
        job.lease_owner_id = "synthetic-worker"
        job.lease_expires_at = src.uploaded_at + timedelta(days=1)
    db.add(job)
    db.flush()
    rel = m.TranscriptionJobSource(job_id=job.id, source_id=src.id, position=0, status=relation_status or m.JobSourceStatus.queued)
    db.add(rel)
    db.flush()
    return job, rel


def _complete_document(db, m, job, rel, now, output_kind="google_docs_transcript"):
    db.add(m.TranscriptionJobOutput(job_id=job.id, job_source_id=rel.id,
        document_id=f"document-{rel.id}", web_view_url="https://docs.google.test/synthetic",
        output_drive_folder_id="synthetic-folder", output_kind=output_kind,
        transcript_standard="transcript_doc_v1.2", document_character_count=20,
        document_created_at=now, persisted_at=now, lease_generation=1))
    db.flush()


@pytest.mark.parametrize("remaining", ["queued", "processing", "failed", "cancelled", "missing_document", "completed"])
@pytest.mark.parametrize("output_kind", ["google_docs_transcript", "yandex_disk_docx_transcript"])
def test_one_shot_source_waits_for_every_full_document(sqlite_db, remaining, output_kind):
    from studio_api.source_deletion import mark_one_fully_exported_source_for_cleanup

    db = sqlite_db
    m, user, project = _owner_project(db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(db, m, project, now)
    src.delete_after_transcripts = True
    first, rel = _job_for_source(db, m, user, project, src, status=m.JobStatus.completed)
    first.media_clip_start_seconds, first.media_clip_end_seconds = 0, 60
    _complete_document(db, m, first, rel, now, output_kind)
    second, other = _job_for_source(db, m, user, project, src, status=m.JobStatus.completed if remaining == "missing_document" else m.JobStatus(remaining))
    second.media_clip_start_seconds, second.media_clip_end_seconds = 60, 120
    if remaining == "completed":
        _complete_document(db, m, second, other, now, output_kind)
    db.commit()
    assert mark_one_fully_exported_source_for_cleanup(db, now=now) is (remaining == "completed")
    if remaining != "completed":
        assert src.deleted_at is None and src.upload_status == m.SourceUploadStatus.uploaded
        second.status = m.JobStatus.completed
        _complete_document(db, m, second, other, now, output_kind)
        db.commit()
        assert mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert src.delete_reason == "all_transcripts_exported"
    assert src.storage_cleanup_status == m.SourceStorageCleanupStatus.pending
    assert src.upload_status == m.SourceUploadStatus.deleted
    assert not mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert db.query(m.TranscriptionJobOutput).count() == 2


@pytest.mark.parametrize("kind", ["historical", "audio", "google", "no_jobs"])
def test_automatic_retirement_preserves_unenrolled_and_external_sources(sqlite_db, kind):
    from studio_api.source_deletion import mark_one_fully_exported_source_for_cleanup

    db = sqlite_db
    m, user, project = _owner_project(db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(db, m, project, now)
    src.delete_after_transcripts = kind != "historical"
    if kind == "audio":
        src.reference_class = "audio_processing"
    if kind == "google":
        src.source_type = m.SourceType.google_drive
    if kind != "no_jobs":
        job, rel = _job_for_source(db, m, user, project, src, status=m.JobStatus.completed)
        _complete_document(db, m, job, rel, now)
    db.commit()
    assert not mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert src.deleted_at is None


def test_audio_lease_protects_only_its_source_and_does_not_starve_other_cleanup(sqlite_db):
    from studio_api.source_deletion import mark_one_fully_exported_source_for_cleanup, mark_one_expired_source_for_cleanup

    db = sqlite_db
    m, user, project = _owner_project(db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    protected = _local_source(db, m, project, now, key="protected", expires_delta=timedelta(seconds=-1))
    eligible = _local_source(db, m, project, now, key="eligible")
    for src in (protected, eligible):
        src.delete_after_transcripts = True
        job, rel = _job_for_source(db, m, user, project, src, status=m.JobStatus.completed)
        _complete_document(db, m, job, rel, now)
    audio = m.AudioPreparationJob(project_id=project.id, owner_user_id=user.id,
        title="Synthetic", status=m.AudioPreparationStatus.processing, options_json="{}", output_destination="download",
        lease_owner_id="synthetic-worker", lease_expires_at=now + timedelta(minutes=1))
    db.add(audio)
    db.flush()
    db.add(m.AudioPreparationJobInput(job_id=audio.id, source_id=protected.id, position=0, ephemeral_reference=False))
    db.commit()
    assert not mark_one_expired_source_for_cleanup(db, now=now)
    assert mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert protected.deleted_at is None and protected.upload_status == m.SourceUploadStatus.uploaded
    assert eligible.delete_reason == "all_transcripts_exported"
    audio.status = m.AudioPreparationStatus.completed
    db.commit()
    assert not mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert mark_one_expired_source_for_cleanup(db, now=now)
    assert protected.delete_reason == "retention_expired"


def test_shared_source_requires_all_saved_results_then_reports_retry_and_verified_deletion(sqlite_db):
    from studio_api.audio_export_receipt import AudioExportReceipt
    from studio_api.audio_preparation_service import complete_audio_drive_export
    from studio_api.source_deletion import (
        claim_next_source_cleanup, finalize_source_cleanup, mark_one_fully_exported_source_for_cleanup,
        retry_server_copy_cleanup, server_copy_payloads,
    )

    db = sqlite_db
    m, user, project = _owner_project(db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(db, m, project, now, expires_delta=timedelta(days=3))
    src.result_cleanup_policy = "after_result"
    completed, relation = _job_for_source(db, m, user, project, src, status=m.JobStatus.completed)
    _complete_document(db, m, completed, relation, now)
    audio = m.AudioPreparationJob(project_id=project.id, owner_user_id=user.id, title="Shared source",
        status=m.AudioPreparationStatus.preview_queued, options_json="{}", output_destination="download")
    db.add(audio)
    db.flush()
    db.add(m.AudioPreparationJobInput(job_id=audio.id, source_id=src.id, position=0, ephemeral_reference=False))
    db.commit()

    def copy():
        return server_copy_payloads(db, [src], now=now)[src.id]

    assert copy()["status"] == "deferred" and copy()["reason"] == "another_operation_uses_source"
    assert not mark_one_fully_exported_source_for_cleanup(db, now=now)
    audio.status = m.AudioPreparationStatus.completed
    audio.output_filename = "prepared.wav"
    audio.output_destination = "google_drive"
    audio.output_drive_folder_id = "synthetic-folder"
    audio.output_drive_folder_url = "https://drive.google.com/drive/folders/synthetic-folder"
    audio.output_drive_folder_name = "Synthetic folder"
    file_id = "synthetic-file-id"
    url = f"https://drive.google.com/file/d/{file_id}/view"
    for content_receipt in (None, AudioExportReceipt(file_id, 10, "a" * 64, None).serialize()):
        audio.current_stage = "google_drive_upload"
        audio.lease_owner_id = "drive-worker"
        audio.lease_generation += 1
        audio.lease_expires_at = now + timedelta(minutes=1)
        db.flush()
        complete_audio_drive_export(db, job_id=audio.id, lease_owner_id="drive-worker",
            lease_generation=audio.lease_generation, file_id=file_id, web_view_url=url, content_receipt=content_receipt)
        if content_receipt is None:
            assert not mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert mark_one_fully_exported_source_for_cleanup(db, now=now)
    assert copy()["status"] == "pending" and copy()["removed_at"] is None
    assert src.upload_status == m.SourceUploadStatus.deleted
    claim = claim_next_source_cleanup(db, owner_id="first-worker", now=now)
    assert claim is not None and claim.source_id == src.id
    assert finalize_source_cleanup(db, claim=claim, now=now, success=False, error_code="storage_delete_failed")
    assert copy()["status"] == "failed" and copy()["retry_available"]
    assert retry_server_copy_cleanup(db, owner_user_id="stranger", project_id=project.id, source_id=src.id, now=now) is None
    for _ in range(2):
        retry = retry_server_copy_cleanup(db, owner_user_id=user.id, project_id=project.id, source_id=src.id, now=now)
        assert retry["status"] == "pending" and not retry["retry_available"]
    assert claim_next_source_cleanup(db, owner_id="new-worker", now=now) is None
    later = now + timedelta(minutes=10)
    retry_claim = claim_next_source_cleanup(db, owner_id="new-worker", now=later)
    assert retry_claim is not None and retry_claim.generation > claim.generation
    assert finalize_source_cleanup(db, claim=retry_claim, now=later, success=True)
    payload = copy()
    assert payload["status"] == "removed" and payload["removed_at"] == later.isoformat()
    assert db.query(m.TranscriptionJobOutput).filter_by(job_id=completed.id).count() == 1
    assert audio.output_drive_file_id == file_id


def test_download_rendering_keeps_input_until_its_active_lease_expires(sqlite_db):
    from studio_api.source_deletion import mark_one_expired_source_for_cleanup
    db = sqlite_db
    m, user, project = _owner_project(db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    source = _local_source(db, m, project, now, expires_delta=timedelta(seconds=-1))
    audio = m.AudioPreparationJob(project_id=project.id, owner_user_id=user.id, title="Synthetic",
        status=m.AudioPreparationStatus.completed, options_json="{}", output_destination="download",
        current_stage="audio_download_rendering", download_slot=1,
        download_expires_at=now - timedelta(seconds=1), lease_owner_id="worker",
        lease_expires_at=now + timedelta(seconds=30))
    db.add(audio)
    db.flush()
    db.add(m.AudioPreparationJobInput(job_id=audio.id, source_id=source.id, position=0, ephemeral_reference=False))
    db.commit()
    assert not mark_one_expired_source_for_cleanup(db, now=now)
    assert source.upload_status == m.SourceUploadStatus.uploaded
    assert mark_one_expired_source_for_cleanup(db, now=now + timedelta(seconds=31))
    assert source.upload_status == m.SourceUploadStatus.expired


@pytest.mark.parametrize("source_kind", ["google_drive", "yandex_disk"])
def test_external_source_deletion_is_logical_and_not_applicable(sqlite_db, source_kind):
    from studio_api.source_deletion import request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = m.Source(
        project_id=project.id,
        source_type=m.SourceType(source_kind),
        original_filename="drive.mp3",
        drive_file_id="drive-file",
        drive_file_url="https://drive.google.com/file/d/drive-file/view",
        upload_status=m.SourceUploadStatus.uploaded,
        uploaded_at=now,
        storage_cleanup_status=m.SourceStorageCleanupStatus.not_applicable,
    )
    sqlite_db.add(src)
    sqlite_db.commit()

    result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now)

    assert result and result.ok
    assert src.deleted_at == now
    assert src.upload_status == m.SourceUploadStatus.deleted
    assert src.storage_cleanup_status == m.SourceStorageCleanupStatus.not_applicable
    assert src.drive_file_id == "drive-file"


def test_queued_job_blocks_source_deletion_without_cleanup_state_change(sqlite_db):
    from studio_api.source_deletion import SourceDeletionReason, request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = m.Source(project_id=project.id, source_type=m.SourceType.local_upload, original_filename="local.mp3", s3_bucket="b", s3_object_key="k", upload_status=m.SourceUploadStatus.uploaded, uploaded_at=now, expires_at=now + timedelta(hours=1))
    sqlite_db.add(src)
    sqlite_db.flush()
    job = m.TranscriptionJob(project_id=project.id, owner_user_id=user.id, status=m.JobStatus.queued)
    sqlite_db.add(job)
    sqlite_db.flush()
    sqlite_db.add(m.TranscriptionJobSource(job_id=job.id, source_id=src.id, position=0, status=m.JobSourceStatus.queued))
    sqlite_db.commit()

    result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now)

    assert result and not result.ok
    assert result.reason == SourceDeletionReason.queued_job_uses_source
    assert src.deleted_at is None
    assert src.storage_cleanup_status == m.SourceStorageCleanupStatus.not_requested


def test_bulk_deletion_preview_counts_eligible_blocked_bytes_and_never_drive_content(sqlite_db):
    from studio_api.source_deletion import bulk_source_deletion_preview

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    eligible = _local_source(sqlite_db, m, project, now, key="eligible")
    eligible.size_bytes = 120
    drive = m.Source(
        project_id=project.id,
        source_type=m.SourceType.google_drive,
        original_filename="drive.mp3",
        drive_file_id="drive-id",
        drive_file_url="https://drive.google.com/file/d/drive-id/view",
        upload_status=m.SourceUploadStatus.uploaded,
        uploaded_at=now,
        size_bytes=80,
        storage_cleanup_status=m.SourceStorageCleanupStatus.not_applicable,
    )
    sqlite_db.add(drive)
    blocked = _local_source(sqlite_db, m, project, now, key="blocked")
    blocked.size_bytes = 60
    _job_for_source(sqlite_db, m, user, project, blocked, status=m.JobStatus.processing)
    sqlite_db.commit()

    preview = bulk_source_deletion_preview(
        sqlite_db,
        owner_user_id=user.id,
        project_id=project.id,
        now=now,
    )

    assert preview is not None
    assert set(preview.eligible_ids) == {eligible.id, drive.id}
    assert len(preview.preview_token) == 64
    assert preview.payload() == {
        "preview_token": preview.preview_token,
        "eligible_count": 2,
        "listed_count": 3,
        "hidden_expired_count": 0,
        "eligible_bytes": 200,
        "eligible_unknown_size_count": 0,
        "blocked_count": 1,
        "blocked_bytes": 60,
        "blocked_unknown_size_count": 0,
        "blocked_reasons": {"processing_job_uses_source": 1},
        "google_drive_files_deleted": 0,
    }


def test_bulk_deletion_preview_separates_expired_hidden_sources_from_browser_list(sqlite_db):
    from studio_api.source_deletion import bulk_source_deletion_preview

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    expired = _local_source(
        sqlite_db,
        m,
        project,
        now,
        key="expired-hidden",
        expires_delta=timedelta(seconds=-1),
    )
    expired.size_bytes = 508_110_000
    sqlite_db.commit()

    preview = bulk_source_deletion_preview(
        sqlite_db,
        owner_user_id=user.id,
        project_id=project.id,
        now=now,
    )

    assert preview is not None
    assert preview.payload()["eligible_count"] == 1
    assert preview.payload()["listed_count"] == 0
    assert preview.payload()["hidden_expired_count"] == 1
    assert preview.payload()["eligible_bytes"] == 508_110_000


@pytest.mark.parametrize(
    ("job_status", "allowed"),
    [
        ("processing", False),
        ("completed", True),
        ("cancelled", True),
        ("failed", True),
    ],
)
def test_deletion_blockers_and_terminal_history(sqlite_db, job_status, allowed):
    from studio_api.source_deletion import SourceDeletionReason, request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now)
    _job_for_source(sqlite_db, m, user, project, src, status=getattr(m.JobStatus, job_status))
    sqlite_db.commit()

    result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now)

    assert result is not None
    assert result.ok is allowed
    if allowed:
        assert src.deleted_at == now
    else:
        assert result.reason == SourceDeletionReason.processing_job_uses_source
        assert src.deleted_at is None


def test_idle_audio_preview_does_not_block_source_deletion(sqlite_db):
    from studio_api.source_deletion import SourceDeletionReason, request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now)
    preparation = m.AudioPreparationJob(
        project_id=project.id,
        owner_user_id=user.id,
        status=m.AudioPreparationStatus.preview_ready,
        title="Подготовка",
        options_json="{}",
        output_destination="download",
    )
    sqlite_db.add(preparation)
    sqlite_db.flush()
    sqlite_db.add(
        m.AudioPreparationJobInput(
            job_id=preparation.id,
            source_id=src.id,
            position=0,
            ephemeral_reference=False,
        )
    )
    sqlite_db.commit()

    result = request_source_deletion(
        sqlite_db,
        owner_user_id=user.id,
        source_id=src.id,
        now=now,
    )

    assert result and result.ok
    assert result.reason == SourceDeletionReason.available
    assert src.deleted_at is not None
    assert src.upload_status == m.SourceUploadStatus.deleted


@pytest.mark.parametrize("status", ["preview_ready", "preview_queued", "queued", "analyzing", "processing"])
@pytest.mark.parametrize("lease", ["missing", "expired", "active"])
def test_retention_defers_only_for_actual_audio_processing(sqlite_db, status, lease):
    from studio_api.source_deletion import mark_one_expired_source_for_cleanup, claim_next_source_cleanup
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    source = _local_source(sqlite_db, m, project, now, expires_delta=timedelta(seconds=-1))
    job = m.AudioPreparationJob(project_id=project.id, owner_user_id=user.id,
        status=m.AudioPreparationStatus(status), title="Synthetic", options_json="{}", output_destination="download",
        lease_owner_id=None if lease == "missing" else "synthetic-worker",
        lease_expires_at=None if lease == "missing" else now + timedelta(seconds=30 if lease == "active" else -1))
    sqlite_db.add(job); sqlite_db.flush()
    sqlite_db.add(m.AudioPreparationJobInput(job_id=job.id, source_id=source.id, position=0, ephemeral_reference=False))
    sqlite_db.commit()
    actual_work = status in {"analyzing", "processing"} and lease == "active"
    assert mark_one_expired_source_for_cleanup(sqlite_db, now=now) is not actual_work
    assert (claim_next_source_cleanup(sqlite_db, owner_id="cleanup", now=now) is None) is actual_work
    if actual_work:
        assert source.upload_status == m.SourceUploadStatus.uploaded
        assert mark_one_expired_source_for_cleanup(sqlite_db, now=now + timedelta(seconds=31))


@pytest.mark.parametrize("lease", ["missing", "expired", "active"])
def test_retention_does_not_keep_stalled_transcription_forever(sqlite_db, lease):
    from studio_api.source_deletion import mark_one_expired_source_for_cleanup
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    source = _local_source(sqlite_db, m, project, now, expires_delta=timedelta(seconds=-1))
    job, _ = _job_for_source(sqlite_db, m, user, project, source, status=m.JobStatus.processing)
    job.lease_owner_id = None if lease == "missing" else "synthetic-worker"
    job.lease_expires_at = None if lease == "missing" else now + timedelta(seconds=30 if lease == "active" else -1)
    sqlite_db.commit()
    assert mark_one_expired_source_for_cleanup(sqlite_db, now=now) is (lease != "active")


@pytest.mark.parametrize("kind", ["transcription", "audio"])
def test_expired_source_is_visible_with_deferral_reason_only_during_current_processing(sqlite_db, kind):
    from sqlalchemy import select
    from studio_api.source_deletion import source_browser_visibility_predicate, source_retention_deferrals, bulk_source_deletion_preview
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    source = _local_source(sqlite_db, m, project, now, expires_delta=timedelta(seconds=-1))
    if kind == "transcription":
        job, _ = _job_for_source(sqlite_db, m, user, project, source, status=m.JobStatus.processing)
    else:
        job = m.AudioPreparationJob(project_id=project.id, owner_user_id=user.id,
            status=m.AudioPreparationStatus.processing, title="Synthetic", options_json="{}", output_destination="download")
        sqlite_db.add(job); sqlite_db.flush()
        sqlite_db.add(m.AudioPreparationJobInput(job_id=job.id, source_id=source.id, position=0, ephemeral_reference=False))
    job.lease_owner_id = "worker"
    job.lease_expires_at = now + timedelta(seconds=20)
    sqlite_db.commit()
    original_expiry = source.expires_at
    visible = lambda at: list(sqlite_db.scalars(select(m.Source.id).where(m.Source.project_id == project.id, source_browser_visibility_predicate(at))))
    assert visible(now) == [source.id]
    assert source_retention_deferrals(sqlite_db, [source.id], now=now) == {
        source.id: "transcription_in_progress" if kind == "transcription" else "audio_processing_in_progress"}
    preview = bulk_source_deletion_preview(sqlite_db, owner_user_id=user.id, project_id=project.id, now=now)
    assert preview.listed_count == 1 and preview.hidden_expired_count == 0
    later = now + timedelta(seconds=21)
    assert visible(later) == []
    assert source_retention_deferrals(sqlite_db, [source.id], now=later) == {}
    assert source.expires_at == original_expiry


def test_retryable_failed_job_blocks_but_skipped_relation_is_ignored(sqlite_db):
    from studio_api.source_deletion import SourceDeletionReason, request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    blocked = _local_source(sqlite_db, m, project, now, key="blocked")
    job, rel = _job_for_source(sqlite_db, m, user, project, blocked, status=m.JobStatus.failed)
    attempt = m.TranscriptionJobSourceAttempt(owner_user_id=user.id, project_id=project.id, job_id=job.id, job_source_id=rel.id, attempt_number=1, stage=m.SourceAttemptStage.prepared, retry_disposition=m.SourceAttemptRetryDisposition.undetermined, created_at=now, updated_at=now)
    sqlite_db.add(attempt)
    skipped = _local_source(sqlite_db, m, project, now, key="skipped")
    _job_for_source(sqlite_db, m, user, project, skipped, status=m.JobStatus.queued, relation_status=m.JobSourceStatus.skipped)
    sqlite_db.commit()

    blocked_result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=blocked.id, now=now)
    skipped_result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=skipped.id, now=now)

    assert blocked_result and not blocked_result.ok
    assert blocked_result.reason == SourceDeletionReason.retryable_failed_job_uses_source
    assert skipped_result and skipped_result.ok
    from studio_api.source_deletion import bulk_source_deletion_preview
    preview = bulk_source_deletion_preview(sqlite_db, owner_user_id=user.id, project_id=project.id, now=now)
    assert preview is not None and preview.eligible_ids == (blocked.id,)
    # Explicit owner deletion abandons the old retry; automated cleanup does not.
    explicit_result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=blocked.id, now=now, discard_failed_retry=True)
    assert explicit_result and explicit_result.ok
    assert blocked.upload_status == m.SourceUploadStatus.deleted
    assert job.status == m.JobStatus.failed


@pytest.mark.parametrize("status", ["queued", "processing"])
def test_explicit_retry_discard_cannot_delete_active_input(sqlite_db, status):
    from studio_api.source_deletion import request_source_deletion
    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    source = _local_source(sqlite_db, m, project, now)
    _job_for_source(sqlite_db, m, user, project, source, status=m.JobStatus(status))
    sqlite_db.commit()
    result = request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=source.id, now=now, discard_failed_retry=True)
    assert result and not result.ok
    assert source.deleted_at is None


def test_retention_expiry_and_candidate_starvation(sqlite_db):
    from studio_api.source_deletion import claim_next_source_cleanup, mark_one_expired_source_for_cleanup

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    blocked = _local_source(sqlite_db, m, project, now, key="blocked", expires_delta=timedelta(seconds=0))
    _job_for_source(sqlite_db, m, user, project, blocked, status=m.JobStatus.processing)
    eligible = _local_source(sqlite_db, m, project, now, key="eligible", expires_delta=timedelta(seconds=0))
    sqlite_db.commit()

    assert mark_one_expired_source_for_cleanup(sqlite_db, now=now)
    assert blocked.upload_status == m.SourceUploadStatus.uploaded
    assert eligible.upload_status == m.SourceUploadStatus.expired
    assert eligible.deleted_at is None
    sqlite_db.commit()
    claim = claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now)
    assert claim and claim.source_id == eligible.id
    assert claim.source_id != blocked.id


def test_cleanup_lease_fencing_reclaim_failure_and_missing_identity(sqlite_db):
    from studio_api.source_deletion import SourceCleanupClaim, claim_next_source_cleanup, finalize_source_cleanup, run_one_source_cleanup

    class Storage:
        def __init__(self, fail=False):
            self.calls = []
            self.fail = fail

        def delete_object_verified(self, key, *, bucket=None):
            self.calls.append((bucket, key))
            if self.fail:
                raise RuntimeError("boom")
            return True

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now, bucket="old-bucket", cleanup_status=m.SourceStorageCleanupStatus.pending)
    src.deleted_at = now
    src.storage_cleanup_not_before_at = now
    sqlite_db.commit()

    first = claim_next_source_cleanup(sqlite_db, owner_id="worker-a", now=now)
    assert first and first.s3_bucket == "old-bucket"
    assert claim_next_source_cleanup(sqlite_db, owner_id="worker-b", now=now) is None
    assert not finalize_source_cleanup(sqlite_db, claim=SourceCleanupClaim(first.source_id, "stale", first.generation, first.s3_bucket, first.s3_object_key, first.reference_class, first.attempt_count), now=now, success=True)
    src.storage_cleanup_lease_expires_at = now - timedelta(seconds=1)
    sqlite_db.commit()
    second = claim_next_source_cleanup(sqlite_db, owner_id="worker-b", now=now)
    assert second and second.generation == first.generation + 1
    storage = Storage(fail=True)
    assert run_one_source_cleanup(sqlite_db, settings=FakeStorageSettings(), owner_id="worker-c", now=now, storage_factory=lambda _: storage) is False or src.s3_object_key == "k"
    # Direct failure finalization preserves identity.
    finalize_source_cleanup(sqlite_db, claim=second, now=now, success=False, error_code="storage_delete_failed")
    assert src.s3_bucket == "old-bucket" and src.s3_object_key == "k"

    src.storage_cleanup_lease_expires_at = now - timedelta(seconds=1)
    sqlite_db.commit()
    third = claim_next_source_cleanup(sqlite_db, owner_id="worker-c", now=now + timedelta(minutes=11))
    assert third
    storage = Storage()
    finalize_source_cleanup(sqlite_db, claim=third, now=now + timedelta(minutes=11), success=True)
    assert src.s3_bucket is None and src.s3_object_key is None


@pytest.mark.parametrize(
    "reference_class,bucket",
    [
        ("transcription", "persisted-bucket"),
        ("audio_processing", "audio-bucket"),
    ],
)
def test_run_one_cleanup_uses_persisted_reference_boundary(sqlite_db, reference_class, bucket):
    from studio_api.source_deletion import run_one_source_cleanup

    class Storage:
        def __init__(self):
            self.calls = []

        def delete_object_verified(self, key, *, bucket=None):
            self.calls.append((bucket, key))
            return True

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now, key="persisted-key", bucket=bucket, cleanup_status=m.SourceStorageCleanupStatus.pending)
    src.reference_class = reference_class
    src.deleted_at = now
    src.storage_cleanup_not_before_at = now
    sqlite_db.commit()
    storage = Storage()
    selected_buckets = []

    def select_storage(selected_settings):
        selected_buckets.append(selected_settings.source_s3_bucket)
        return storage

    assert run_one_source_cleanup(sqlite_db, settings=FakeStorageSettings(), owner_id="worker", now=now, storage_factory=select_storage)
    assert selected_buckets == [bucket]
    assert storage.calls == [(bucket, "persisted-key")]
    assert src.s3_bucket is None and src.s3_object_key is None


def test_multipart_cleanup_confirms_session_and_object_absence_before_finalizing(sqlite_db):
    from studio_api.source_deletion import run_one_source_cleanup

    class Storage:
        def __init__(self):
            self.calls = []

        def abort_multipart_upload(self, key, upload_id):
            self.calls.append(("abort", key, upload_id))

        def multipart_upload_absent(self, key, upload_id):
            self.calls.append(("confirm-abort", key, upload_id))
            return True

        def delete_object_verified(self, key, *, bucket=None):
            self.calls.append(("delete-confirmed", bucket, key))
            return True

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(
        sqlite_db,
        m,
        project,
        now,
        key="multipart-key",
        bucket="persisted-bucket",
        status=m.SourceUploadStatus.pending,
        expires_delta=timedelta(seconds=0),
        cleanup_status=m.SourceStorageCleanupStatus.pending,
    )
    src.upload_protocol = m.SourceUploadProtocol.multipart.value
    src.multipart_upload_id = "upload-session"
    src.multipart_part_size_bytes = 8 * 1024 * 1024
    src.multipart_part_count = 2
    src.storage_cleanup_not_before_at = now
    sqlite_db.commit()
    storage = Storage()

    assert run_one_source_cleanup(
        sqlite_db,
        settings=FakeStorageSettings(),
        owner_id="worker",
        now=now,
        storage_factory=lambda _: storage,
    )
    assert storage.calls == [
        ("abort", "multipart-key", "upload-session"),
        ("confirm-abort", "multipart-key", "upload-session"),
        ("delete-confirmed", "persisted-bucket", "multipart-key"),
    ]
    assert src.storage_cleanup_status == m.SourceStorageCleanupStatus.completed
    assert src.s3_bucket is None and src.s3_object_key is None



def test_cleanup_bucket_mismatch_fails_without_delete_and_missing_identity_is_unclaimed(sqlite_db):
    from studio_api.source_deletion import claim_next_source_cleanup, run_one_source_cleanup

    class Storage:
        def __init__(self):
            self.calls = []

        def delete_object_verified(self, key, *, bucket=None):
            self.calls.append((bucket, key))
            return True

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    mismatch = _local_source(sqlite_db, m, project, now, key="persisted-key", bucket="other-bucket", cleanup_status=m.SourceStorageCleanupStatus.pending)
    mismatch.deleted_at = now
    mismatch.storage_cleanup_not_before_at = now
    sqlite_db.commit()
    storage = Storage()
    assert run_one_source_cleanup(sqlite_db, settings=FakeStorageSettings(), owner_id="worker", now=now, storage_factory=lambda _: storage)
    assert storage.calls == []
    assert mismatch.storage_cleanup_status == m.SourceStorageCleanupStatus.failed
    assert mismatch.storage_cleanup_error_code == "storage_identity_mismatch"
    assert mismatch.s3_bucket == "other-bucket" and mismatch.s3_object_key == "persisted-key"

    missing = _local_source(sqlite_db, m, project, now, key=None, bucket=None, cleanup_status=m.SourceStorageCleanupStatus.pending)
    missing.deleted_at = now
    missing.s3_bucket = None
    missing.s3_object_key = None
    missing.storage_cleanup_not_before_at = now
    mismatch.storage_cleanup_not_before_at = now + timedelta(days=1)
    sqlite_db.commit()
    assert claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now) is None
    assert missing.storage_cleanup_status == m.SourceStorageCleanupStatus.pending


def test_repeated_delete_is_idempotent_for_audit_and_diagnostics(sqlite_db, monkeypatch):
    import studio_api.source_deletion as deletion
    from studio_api.source_deletion import request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now)
    diagnostics = []
    monkeypatch.setattr(deletion, "write_diagnostic_event", lambda **kwargs: diagnostics.append(kwargs))
    sqlite_db.commit()
    assert request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now).ok
    sqlite_db.commit()
    deleted_at = src.deleted_at
    requested_at = src.storage_cleanup_requested_at
    first_audits = sqlite_db.query(m.AuditEvent).count()
    first_diagnostics = len(diagnostics)
    assert request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now + timedelta(minutes=1)).ok
    sqlite_db.commit()
    assert src.deleted_at.replace(tzinfo=timezone.utc) == deleted_at.replace(tzinfo=timezone.utc)
    assert src.storage_cleanup_requested_at.replace(tzinfo=timezone.utc) == requested_at.replace(tzinfo=timezone.utc)
    assert sqlite_db.query(m.AuditEvent).count() == first_audits
    assert len(diagnostics) == first_diagnostics


def test_cleanup_claim_and_success_finalization_clears_private_object_identity(sqlite_db):
    from studio_api.source_deletion import claim_next_source_cleanup, finalize_source_cleanup, request_source_deletion

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = m.Source(project_id=project.id, source_type=m.SourceType.local_upload, original_filename="local.mp3", s3_bucket="b", s3_object_key="k", upload_status=m.SourceUploadStatus.uploaded, uploaded_at=now, expires_at=now + timedelta(hours=1))
    sqlite_db.add(src)
    sqlite_db.commit()
    assert request_source_deletion(sqlite_db, owner_user_id=user.id, source_id=src.id, now=now).ok
    sqlite_db.commit()

    claim = claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now)
    assert claim is not None
    assert claim.s3_object_key == "k"
    sqlite_db.commit()

    assert finalize_source_cleanup(sqlite_db, claim=claim, now=now + timedelta(seconds=1), success=True)
    assert src.storage_cleanup_status == m.SourceStorageCleanupStatus.completed
    assert src.s3_bucket is None
    assert src.s3_object_key is None
    assert src.original_filename == "local.mp3"


def test_source_diagnostics_registry_accepts_only_safe_metadata(sqlite_db):
    import json
    from sqlalchemy.orm import sessionmaker
    from studio_api.diagnostics import write_diagnostic_event

    m, user, project = _owner_project(sqlite_db)
    sqlite_db.commit()
    SessionLocal = sessionmaker(bind=sqlite_db.get_bind(), expire_on_commit=False)
    now = datetime(2026, 7, 20, tzinfo=timezone.utc)

    valid = write_diagnostic_event(
        owner_user_id=user.id,
        component="api",
        event_code="SOURCE_DELETION_REQUESTED",
        project_id=project.id,
        metadata={"source_type": "local_upload", "deletion_reason": "user_deleted", "boundary": "source_deletion"},
        session_factory=SessionLocal,
        now=now,
    )
    assert valid.accepted and valid.persisted
    row = sqlite_db.query(m.DiagnosticEvent).filter_by(event_code="SOURCE_DELETION_REQUESTED").one()
    persisted = json.loads(row.metadata_json)
    assert persisted == {"source_type": "local_upload", "deletion_reason": "user_deleted", "boundary": "source_deletion"}
    assert "source_id" not in persisted and "job_id" not in persisted
    assert "bucket" not in persisted and "object_key" not in persisted and "filename" not in persisted

    bad_boundary = write_diagnostic_event(
        owner_user_id=user.id,
        component="api",
        event_code="SOURCE_DELETION_REQUESTED",
        project_id=project.id,
        metadata={"source_type": "local_upload", "deletion_reason": "user_deleted", "boundary": "storage/s3"},
        session_factory=SessionLocal,
        now=now,
    )
    assert not bad_boundary.accepted and bad_boundary.reason == "invalid_metadata"

    forbidden = write_diagnostic_event(
        owner_user_id=user.id,
        component="worker",
        event_code="SOURCE_STORAGE_CLEANUP_STARTED",
        project_id=project.id,
        metadata={"source_type": "local_upload", "cleanup_attempt": 1, "boundary": "source_cleanup", "bucket": "private-bucket"},
        session_factory=SessionLocal,
        now=now,
    )
    assert not forbidden.accepted and forbidden.reason == "invalid_metadata"
    assert sqlite_db.query(m.DiagnosticEvent).count() == 1


@pytest.mark.parametrize(
    "mutation",
    ["owner", "generation", "status", "bucket", "key"],
)
def test_cleanup_finalization_requires_full_claim_identity(sqlite_db, mutation):
    from studio_api.source_deletion import SourceCleanupClaim, claim_next_source_cleanup, finalize_source_cleanup

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    src = _local_source(sqlite_db, m, project, now, key="claimed-key", bucket="claimed-bucket", cleanup_status=m.SourceStorageCleanupStatus.pending)
    src.deleted_at = now
    src.storage_cleanup_not_before_at = now
    sqlite_db.commit()

    claim = claim_next_source_cleanup(sqlite_db, owner_id="worker-a", now=now)
    assert claim is not None
    bad_claim = claim
    if mutation == "owner":
        bad_claim = SourceCleanupClaim(claim.source_id, "other-worker", claim.generation, claim.s3_bucket, claim.s3_object_key, claim.reference_class, claim.attempt_count)
    elif mutation == "generation":
        bad_claim = SourceCleanupClaim(claim.source_id, claim.owner_id, claim.generation + 1, claim.s3_bucket, claim.s3_object_key, claim.reference_class, claim.attempt_count)
    elif mutation == "status":
        src.storage_cleanup_status = m.SourceStorageCleanupStatus.failed
    elif mutation == "bucket":
        src.s3_bucket = "changed-bucket"
    elif mutation == "key":
        src.s3_object_key = "changed-key"
    sqlite_db.commit()

    assert not finalize_source_cleanup(sqlite_db, claim=bad_claim, now=now, success=True)
    assert src.storage_cleanup_completed_at is None
    assert src.s3_bucket is not None
    assert src.s3_object_key is not None
    if mutation not in {"owner", "generation"}:
        assert src.storage_cleanup_owner_id == claim.owner_id
        assert src.storage_cleanup_lease_expires_at is not None


def test_cleanup_exact_failure_preserves_identity_and_success_clears_identity(sqlite_db):
    from studio_api.source_deletion import claim_next_source_cleanup, finalize_source_cleanup

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    failing = _local_source(sqlite_db, m, project, now, key="failure-key", bucket="failure-bucket", cleanup_status=m.SourceStorageCleanupStatus.pending)
    failing.deleted_at = now
    failing.storage_cleanup_not_before_at = now
    succeeding = _local_source(sqlite_db, m, project, now, key="success-key", bucket="success-bucket", cleanup_status=m.SourceStorageCleanupStatus.pending)
    succeeding.deleted_at = now
    succeeding.storage_cleanup_not_before_at = now + timedelta(seconds=1)
    sqlite_db.commit()

    failure_claim = claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now)
    assert failure_claim and failure_claim.source_id == failing.id
    assert finalize_source_cleanup(sqlite_db, claim=failure_claim, now=now, success=False, error_code="storage_delete_failed")
    assert failing.storage_cleanup_status == m.SourceStorageCleanupStatus.failed
    assert failing.s3_bucket == "failure-bucket" and failing.s3_object_key == "failure-key"
    assert failing.storage_cleanup_owner_id is None

    success_claim = claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now + timedelta(seconds=1))
    assert success_claim and success_claim.source_id == succeeding.id
    assert finalize_source_cleanup(sqlite_db, claim=success_claim, now=now + timedelta(seconds=1), success=True)
    assert succeeding.storage_cleanup_status == m.SourceStorageCleanupStatus.completed
    assert succeeding.s3_bucket is None and succeeding.s3_object_key is None


def test_audit_source_lifecycle_metadata_contract(sqlite_db):
    import json
    from studio_api.audit import audit

    m, user, project = _owner_project(sqlite_db)
    audit(
        sqlite_db,
        "source.deletion_blocked",
        actor_user_id=user.id,
        subject_user_id=user.id,
        blocker="queued_job_uses_source",
        deletion_reason="user_deleted",
        cleanup_outcome="completed",
        cleanup_attempt=7,
        source_id="private-source",
        job_id="private-job",
        project_id="private-project",
        bucket="private-bucket",
        object_key="private/key",
        filename="secret.mp3",
        url="https://example.invalid/secret",
        owner="worker",
        generation=3,
        exception="Traceback secret-token",
        token="secret-token",
    )
    audit(
        sqlite_db,
        "source.storage_cleanup_failed",
        blocker="not-a-safe-blocker",
        deletion_reason="hard_deleted",
        cleanup_outcome="raw_failure",
        cleanup_attempt=-1,
    )
    audit(sqlite_db, "source.storage_cleanup_failed", cleanup_attempt=100001)
    audit(sqlite_db, "source.storage_cleanup_failed", cleanup_attempt=True)
    audit(
        sqlite_db,
        "storage.reconciliation_applied",
        planned_count=3,
        deleted_count=2,
        failed_count=1,
        deleted_bytes=4096,
        upload_protocol="multipart",
        object_key="private/object",
    )
    # Existing legacy safe keys still persist.
    audit(sqlite_db, "credential.updated", provider="openai", credential_id="cred-safe", session_id="sess-safe", reason="rotation")
    sqlite_db.commit()

    rows = sqlite_db.query(m.AuditEvent).all()
    blocked = [row for row in rows if row.event_type == "source.deletion_blocked"]
    cleanup_failures = [row for row in rows if row.event_type == "source.storage_cleanup_failed"]
    credential_updates = [row for row in rows if row.event_type == "credential.updated"]
    reconciliation = [row for row in rows if row.event_type == "storage.reconciliation_applied"]

    assert len(rows) == 6
    assert len(blocked) == 1
    assert len(cleanup_failures) == 3
    assert len(credential_updates) == 1
    assert len(reconciliation) == 1
    persisted = json.loads(blocked[0].metadata_json)
    assert persisted == {
        "blocker": "queued_job_uses_source",
        "deletion_reason": "user_deleted",
        "cleanup_outcome": "completed",
        "cleanup_attempt": 7,
    }
    assert all(json.loads(row.metadata_json) == {} for row in cleanup_failures)
    assert json.loads(credential_updates[0].metadata_json) == {"credential_id": "cred-safe", "provider": "openai", "reason": "rotation", "session_id": "sess-safe"}
    assert json.loads(reconciliation[0].metadata_json) == {
        "deleted_bytes": 4096,
        "deleted_count": 2,
        "failed_count": 1,
        "planned_count": 3,
        "upload_protocol": "multipart",
    }


def test_cleanup_sql_selection_skips_more_than_100_processing_blocked_sources(sqlite_db):
    from studio_api.source_deletion import claim_next_source_cleanup, mark_one_expired_source_for_cleanup

    m, user, project = _owner_project(sqlite_db)
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for idx in range(105):
        src = _local_source(sqlite_db, m, project, now - timedelta(minutes=idx + 2), key=f"blocked-{idx}", expires_delta=timedelta(seconds=0))
        _job_for_source(sqlite_db, m, user, project, src, status=m.JobStatus.processing)
    skipped = _local_source(sqlite_db, m, project, now - timedelta(minutes=1), key="skipped-processing", expires_delta=timedelta(seconds=0))
    _job_for_source(sqlite_db, m, user, project, skipped, status=m.JobStatus.processing, relation_status=m.JobSourceStatus.skipped)
    eligible = _local_source(sqlite_db, m, project, now, key="eligible-later", expires_delta=timedelta(seconds=0))
    sqlite_db.commit()

    assert mark_one_expired_source_for_cleanup(sqlite_db, now=now)
    assert skipped.upload_status == m.SourceUploadStatus.expired
    assert eligible.upload_status == m.SourceUploadStatus.uploaded
    sqlite_db.commit()

    skipped.deleted_at = now
    skipped.storage_cleanup_not_before_at = now
    eligible.upload_status = m.SourceUploadStatus.expired
    eligible.deleted_at = now
    eligible.storage_cleanup_status = m.SourceStorageCleanupStatus.pending
    eligible.storage_cleanup_not_before_at = now + timedelta(seconds=1)
    sqlite_db.commit()
    claim = claim_next_source_cleanup(sqlite_db, owner_id="worker", now=now)
    assert claim is not None
    assert claim.source_id == skipped.id
    assert claim.source_id != eligible.id
    assert claim_next_source_cleanup(sqlite_db, owner_id="worker-2", now=now) is None


def test_job_source_final_validation_compiles_to_no_key_update(monkeypatch):
    from sqlalchemy import select
    from sqlalchemy.dialects import postgresql
    from studio_api.models import Source

    stmt = select(Source).where(Source.id.in_(["source-a"])).order_by(Source.id.asc()).with_for_update(key_share=True)
    compiled = str(stmt.compile(dialect=postgresql.dialect()))
    assert "FOR NO KEY UPDATE" in compiled
    assert "FOR UPDATE" not in compiled.replace("FOR NO KEY UPDATE", "")


def test_cleanup_cli_uses_canonical_cleanup_runner(monkeypatch, capsys):
    monkeypatch.setenv("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")
    from studio_api.config import get_settings

    get_settings.cache_clear()
    from studio_api import cli

    settings = object()
    now = datetime(2026, 7, 27, tzinfo=timezone.utc)
    calls = []

    class FakeSession:
        closed = False

        def close(self):
            self.closed = True

    db = FakeSession()
    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    monkeypatch.setattr(cli, "SessionLocal", lambda: db)
    monkeypatch.setattr(cli, "utcnow", lambda: now)
    monkeypatch.setattr(
        cli,
        "run_one_source_cleanup",
        lambda actual_db, **kwargs: calls.append((actual_db, kwargs)) or True,
    )

    assert cli.cleanup_sources() == 0
    assert calls == [
        (
            db,
            {
                "settings": settings,
                "owner_id": "legacy-source-cleanup",
                "now": now,
            },
        )
    ]
    assert db.closed is True
    assert capsys.readouterr().out == "Expired local-upload sources cleaned: 1\n"
