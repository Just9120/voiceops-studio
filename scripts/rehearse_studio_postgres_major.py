'''Rehearse the Studio PostgreSQL 17.10 to 19.0 change on disposable fixtures.'''
from contextlib import ExitStack
import json
import os
import re
import subprocess
import sys
import time
from uuid import uuid4

from alembic.config import Config
from alembic.script import ScriptDirectory
import psycopg
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.orm import Session
import yaml

from rehearse_studio_release import apply_roles
from rehearse_studio_restore import DrillFailure, OwnedNetwork, OwnedPostgres, ROOT, _run
from studio_api.models import JobStatus, Project, TranscriptionJob, User


SOURCE_IMAGE = "postgres:17.10@sha256:9c1534cbf839ec70409508a874f4c02bf4739de2f32f77efe080eef1cfd34bf4"
PASSWORD = "synthetic-storage-drill-only"
APP = ROOT / "apps/studio-api"
ALEMBIC = APP / "alembic.ini"


def image_id(reference):
    _run(["docker", "pull", "--platform", "linux/amd64", reference], timeout=150)
    sha = _run(["docker", "image", "inspect", "--format", "{{.Id}}", reference]).decode().strip()
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", sha):
        raise DrillFailure("storage_image_id_invalid")
    return sha


def open_postgres(cleanup, reference, mount):
    network = OwnedNetwork(uuid4().hex)
    cleanup.callback(network.close)
    network.start()
    database = OwnedPostgres(image_id(reference), network.nonce, "restore", network, data_mount=mount)
    cleanup.callback(database.close)
    database.start()
    database.sql(f"ALTER ROLE studio_drill PASSWORD '{PASSWORD}';".encode())
    database.exec(["sh", "-ec", 'cat > "$PGDATA/pg_hba.conf"'],
                  input=b"local all all trust\nhost all all 0.0.0.0/0 scram-sha-256\n")
    database.sql(b"SELECT pg_reload_conf();")
    rejected_url = database_url(database).set(
        drivername="postgresql", password="synthetic-invalid-password",
    ).render_as_string(hide_password=False)
    for _ in range(20):
        try:
            with psycopg.connect(rejected_url, connect_timeout=3):
                pass
        except psycopg.OperationalError as exc:
            if "password authentication failed" in str(exc):
                return database
            raise
        time.sleep(0.1)
    raise DrillFailure("postgres_storage_password_authentication_not_enforced")


def database_url(database, role="studio_drill"):
    return make_url(database.application_url()).set(username=role, password=PASSWORD)


def seed(database):
    engine = create_engine(database_url(database))
    try:
        with Session(engine) as session:
            owner = User(email="storage-drill@example.test")
            session.add(owner)
            session.flush()
            project = Project(owner_user_id=owner.id, title="Synthetic storage rehearsal")
            session.add(project)
            session.flush()
            job = TranscriptionJob(
                project_id=project.id, owner_user_id=owner.id, status=JobStatus.queued,
                provider="elevenlabs", title="Synthetic queued job", language="ru", options_json="{}",
            )
            session.add(job)
            session.flush()
            identity = job.id
            session.commit()
            return identity
    finally:
        engine.dispose()


def role_readback(database, job_id):
    for role, query, params, expected in (
        ("studio_api", "SELECT count(*) FROM users WHERE email=%s", ("storage-drill@example.test",), (1,)),
        ("studio_worker", "SELECT id, status::text FROM transcription_jobs WHERE id=%s", (job_id,), (job_id, "queued")),
    ):
        url = database_url(database, role).set(drivername="postgresql").render_as_string(hide_password=False)
        with psycopg.connect(url, connect_timeout=5) as connection:
            result = connection.execute(query, params).fetchone()
            identity = connection.execute("SELECT current_user, rolsuper FROM pg_roles WHERE rolname=current_user").fetchone()
        if result != expected or identity != (role, False):
            raise DrillFailure("storage_role_or_data_readback_mismatch")


def rehearse():
    compose = yaml.safe_load((ROOT / "deploy/studio/compose.platform.yml").read_bytes())
    image = compose["services"]["postgres"]["image"]
    if not re.fullmatch(r"postgres:19\.0-trixie@sha256:[a-f0-9]{64}", image):
        raise DrillFailure("postgres_target_not_pinned_for_this_rehearsal")

    with ExitStack() as cleanup:
        source = open_postgres(cleanup, SOURCE_IMAGE, "/var/lib/postgresql/data")
        target = open_postgres(cleanup, image, "/var/lib/postgresql")
        for db, expected in ((source, b"170010"), (target, b"190000")):
            if db.sql(b"SHOW server_version_num;").strip() != expected:
                raise DrillFailure("postgres_server_version_mismatch")
        config = Config(str(ALEMBIC))
        schema = ScriptDirectory.from_config(config).get_current_head().encode()
        env = {
            **os.environ,
            "STUDIO_DATABASE_URL": database_url(source).render_as_string(hide_password=False),
            "PYTHONPATH": str(APP),
        }
        subprocess.run([sys.executable, "-m", "alembic", "-c", str(ALEMBIC), "upgrade", "head"],
                       env=env, cwd=APP, check=True, timeout=90)
        apply_roles(source, ROOT, password=PASSWORD)
        identity = seed(source)
        role_readback(source, identity)
        dump = source.exec(["pg_dump", "-Fc", "-O", "-x", "-U", "studio_drill", "-d", "studio_drill"])
        if not dump.startswith(b"PGDMP"):
            raise DrillFailure("postgres_invalid_storage_dump")
        target.exec(["pg_restore", "--exit-on-error", "-O", "-x", "-U", "studio_drill", "-d", "studio_drill"],
                    input=dump)
        apply_roles(target, ROOT, password=PASSWORD)
        version_sql = b"SELECT version_num FROM alembic_version;"
        if source.sql(version_sql).strip() != schema or target.sql(version_sql).strip() != schema:
            raise DrillFailure("postgres_restored_schema_mismatch")
        extensions_sql = b"SELECT extname FROM pg_extension ORDER BY extname;"
        if source.sql(extensions_sql) != target.sql(extensions_sql):
            raise DrillFailure("postgres_restored_extensions_mismatch")
        cluster_sql = b"SELECT system_identifier FROM pg_control_system();"
        if (source.sql(cluster_sql) == target.sql(cluster_sql)
                or target.sql(b"SHOW data_directory;").strip() != b"/var/lib/postgresql/19/docker"):
            raise DrillFailure("postgres_target_cluster_boundary_invalid")
        role_readback(target, identity)
        role_readback(source, identity)
    print(json.dumps({"result": "PASS", "source": "17.10", "target": "19.0",
                      "schema": schema.decode(), "source_retained_readable": True}))


if __name__ == "__main__":
    rehearse()
