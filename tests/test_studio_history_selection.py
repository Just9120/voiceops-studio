"""Selected history visibility keeps durable jobs and active work intact."""
from datetime import timedelta
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from uuid import uuid4

from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory
from fastapi.testclient import TestClient
import pytest
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "apps/studio-api"))
if "STUDIO_DATABASE_HOST" not in os.environ:
    os.environ.setdefault("STUDIO_DATABASE_URL", "sqlite+pysqlite:///:memory:")

from studio_api import main
from studio_api.db import Base
from studio_api.models import (
    AuditEvent, JobSourceStatus, JobStatus, Project, Source, SourceAttemptRetryDisposition,
    SourceAttemptStage, SourceType, TranscriptionJob, TranscriptionJobOutput, TranscriptionJobSource,
    TranscriptionJobSourceAttempt, User,
)
from studio_api.security import utcnow


@pytest.fixture
def review(tmp_path, monkeypatch):
    engine = create_engine("sqlite+pysqlite:///" + (tmp_path / "history.db").as_posix())
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine)
    ids = {name: str(uuid4()) for name in ("selected", "untouched", "active", "foreign", "pinned", "needs_action")}
    moment = utcnow()
    with factory.begin() as session:
        session.add_all([User(id="owner", email="owner@example.test"), User(id="stranger", email="other@example.test")])
        session.add_all([Project(id="project", owner_user_id="owner", title="History"),
                         Project(id="foreign", owner_user_id="stranger", title="Other")])
        for name, identifier in ids.items():
            status = {"active": JobStatus.queued, "needs_action": JobStatus.failed}.get(name, JobStatus.completed)
            session.add(TranscriptionJob(
                id=identifier, project_id="foreign" if name == "foreign" else "project",
                owner_user_id="stranger" if name == "foreign" else "owner",
                title=name, status=status,
                terminal_dismissed_at=None if name == "pinned" else moment,
                created_at=moment - timedelta(seconds=1), updated_at=moment, finished_at=moment,
            ))
        session.add(Source(id="source", project_id="project", source_type=SourceType.google_drive,
                           original_filename="synthetic.wav"))
        session.flush()
        chosen_source = TranscriptionJobSource(
            job_id=ids["selected"], source_id="source", position=0, status=JobSourceStatus.queued,
        )
        uncertain_source = TranscriptionJobSource(
            job_id=ids["needs_action"], source_id="source", position=0, status=JobSourceStatus.queued,
        )
        session.add_all([chosen_source, uncertain_source])
        session.flush()
        session.add(TranscriptionJobOutput(
            job_id=ids["selected"], job_source_id=chosen_source.id, document_id="synthetic-doc",
            output_kind="google_docs_transcript", web_view_url="https://docs.google.com/document/d/synthetic-doc/edit",
            output_drive_folder_id="synthetic-folder", transcript_standard="transcript_doc",
            document_character_count=12, document_created_at=moment, persisted_at=moment, lease_generation=1,
        ))
        session.add(TranscriptionJobSourceAttempt(
            owner_user_id="owner", project_id="project", job_id=ids["needs_action"], job_source_id=uncertain_source.id,
            attempt_number=1, stage=SourceAttemptStage.failed, provider_request_started_at=moment,
            retry_disposition=SourceAttemptRetryDisposition.provider_outcome_uncertain,
        ))
    auth = SimpleNamespace(reauthenticated_at=moment, csrf_hash="synthetic-history-session")

    def db_override():
        with factory() as session:
            yield session

    def current_owner():
        return auth, SimpleNamespace(id="owner")

    for dependency, substitute in (
        (main.get_db, db_override), (main.current_session, current_owner), (main.require_csrf, current_owner),
    ):
        monkeypatch.setitem(main.app.dependency_overrides, dependency, substitute)
    monkeypatch.setattr(main.limiter, "check", lambda *_args: None)
    yield TestClient(main.app), factory, auth, ids
    engine.dispose()


def visible_jobs(client):
    result = client.get("/api/projects/project/jobs")
    assert result.status_code == 200, result.text
    return {row["id"] for row in result.json()["jobs"]}


def test_history_selection_is_persisted_idempotently_without_project_reset(review):
    client, db, _, ids = review
    selection = ids["selected"]
    command = {"confirm_clear": True, "job_ids": [selection]}
    initial = visible_jobs(client)
    path = "/api/projects/project/history/hide"
    with db() as session:
        previous_update = session.get(TranscriptionJob, selection).updated_at
    first = client.post(path, json=command)
    assert first.status_code == 200, first.text
    assert first.json() == {"ok": True, "selected_job_count": 1, "hidden_job_count": 1}
    assert visible_jobs(client) == initial - {selection}
    replay = client.post(path, json=command)
    assert replay.status_code == 200
    assert replay.json()["hidden_job_count"] == 0
    with db.begin() as session:
        job = session.get(TranscriptionJob, selection)
        assert job.status == JobStatus.completed and job.history_hidden_at is not None
        assert job.updated_at == previous_update
        assert session.get(Project, "project").history_reset_at is None
        output = session.scalars(select(TranscriptionJobOutput).where(TranscriptionJobOutput.job_id == selection)).one()
        assert output.document_id == "synthetic-doc"
        audit = session.scalars(select(AuditEvent).where(AuditEvent.event_type == "history.selection_hidden")).one()
        assert json.loads(audit.metadata_json) == {"hidden_count": 1}
        job.status = JobStatus.queued
    assert selection in visible_jobs(client)


@pytest.mark.parametrize("ineligible", ["active", "pinned", "foreign", "needs_action"])
def test_mixed_stale_selection_does_not_hide_any_record(review, ineligible):
    client, db, _, ids = review
    before = visible_jobs(client)
    result = client.post("/api/projects/project/history/hide", json={
        "confirm_clear": True, "job_ids": [ids["selected"], ids[ineligible]],
    })
    assert result.status_code == 409 and result.json()["detail"]["reason"] == "history_selection_changed"
    assert visible_jobs(client) == before
    with db() as session:
        assert session.get(TranscriptionJob, ids["selected"]).history_hidden_at is None


def test_selected_cleanup_requires_explicit_confirmation_and_recent_auth(review):
    client, _, auth, ids = review
    path = "/api/projects/project/history/hide"
    target = ids["selected"]
    assert client.post(path, json={"confirm_clear": False, "job_ids": [target]}).status_code == 422
    assert client.post(path, json={"confirm_clear": True, "job_ids": [target, target]}).status_code == 422
    auth.reauthenticated_at = None
    response = client.post(path, json={"confirm_clear": True, "job_ids": [target]})
    assert response.status_code == 409 and response.json()["detail"]["reason"] == "recent_reauthentication_required"
    assert target in visible_jobs(client)


def test_history_selection_migration_preserves_legacy_rows_and_guards_visibility_on_downgrade():
    config = Config(str(Path(__file__).resolve().parents[1] / "apps/studio-api/alembic.ini"))
    scripts = ScriptDirectory.from_config(config)
    revision = scripts.get_revision("0048_history_selection")
    assert scripts.get_heads() == [revision.revision]
    assert revision.down_revision == "0047_obs_import"
    engine = create_engine("sqlite+pysqlite:///:memory:")
    try:
        with engine.begin() as connection:
            connection.execute(text("CREATE TABLE transcription_jobs (id TEXT PRIMARY KEY)"))
            connection.execute(text("INSERT INTO transcription_jobs (id) VALUES ('legacy')"))
            with Operations.context(MigrationContext.configure(connection)):
                revision.module.upgrade()
                revision.module.upgrade()
                assert connection.execute(text("SELECT id, history_hidden_at FROM transcription_jobs")).one() == ("legacy", None)
                connection.execute(text("UPDATE transcription_jobs SET history_hidden_at = '2026-11-29'"))
                with pytest.raises(RuntimeError, match="History visibility selections require backup"):
                    revision.module.downgrade()
                assert connection.execute(text("SELECT history_hidden_at FROM transcription_jobs")).scalar_one() == "2026-11-29"
                connection.execute(text("UPDATE transcription_jobs SET history_hidden_at = NULL"))
                revision.module.downgrade()
                assert connection.execute(text("SELECT id FROM transcription_jobs")).scalar_one() == "legacy"
    finally:
        engine.dispose()
