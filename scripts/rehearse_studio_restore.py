"""Real custom-format PostgreSQL dump/restore with synthetic Studio data only.

No URL, source dump, production target, secret file or existing container is
accepted. Two owned, network-isolated tmpfs containers use a locally cached
postgres:17 image. The default restored copy remains quarantined. The Linux
test may probe authenticated access only after reconciling a separately read
synthetic deletion inventory, using an owned internal network without published ports.
"""
from __future__ import annotations

import base64
import argparse
import enum
import ipaddress
import json
import math
import re
import subprocess
import sys
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from sqlalchemy import create_engine, create_mock_engine, select
from sqlalchemy.orm import Session as DbSession

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/studio-api"))
from studio_api.db import Base
from studio_api.models import Project, RealtimeTranscriptDraft, Session, TrustedDevice, User
from studio_api.realtime_drafts import save_realtime_draft
from studio_api.security import token_hash
from studio_api.recovery_quarantine import quarantine_statements

LABEL = "studio.synthetic-recovery-drill"
CLEARED_SESSION_ID = "cleared-after-backup".ljust(20, "_")
PERSONAL_RPO_SECONDS = 12 * 3600
PERSONAL_RTO_SECONDS = 4 * 3600
OLD_SESSION_TOKEN = "synthetic-original-session-token"


class DrillFailure(RuntimeError):
    pass


def _run(args, *, input=None, timeout=20):
    try:
        result = subprocess.run(args, input=input, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise DrillFailure("isolated_restore_command_unavailable_or_timeout") from None
    if result.returncode:
        # Command output may include fixture text; never include it in reports.
        raise DrillFailure("isolated_restore_command_failed")
    if len(result.stdout) > 64 * 1024 * 1024:
        raise DrillFailure("isolated_restore_output_budget_exceeded")
    return result.stdout


def _literal(value):
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, enum.Enum):
        value = value.name
    if isinstance(value, bytes):
        return "decode('" + value.hex() + "','hex')"
    if isinstance(value, (datetime, date)):
        value = value.isoformat()
    if isinstance(value, (float, int)):
        return str(value)
    if not isinstance(value, str):
        raise DrillFailure("unsupported_fixture_value")
    return "'" + value.replace("'", "''") + "'"


def fixture_sql():
    """Use real model schema/defaults and the real encrypted Live writer."""
    statements = []
    dialect = create_mock_engine("postgresql+psycopg://", lambda sql, *a, **kw: statements.append(
        str(sql.compile(dialect=dialect.dialect)) + ";"))
    Base.metadata.create_all(dialect)
    engine = create_engine("sqlite+pysqlite:///:memory:")
    Base.metadata.create_all(engine)
    now = datetime.now(timezone.utc)
    class Settings:
        credential_key_id = "synthetic-drill"
        @staticmethod
        def master_key_b64():
            return base64.b64encode(b"s" * 32).decode()
    with DbSession(engine) as db:
        user = User(id=str(uuid.uuid4()), email="recovery-drill@example.test")
        project = Project(id=str(uuid.uuid4()), owner_user_id=user.id, title="Synthetic restore")
        db.add_all([user, project])
        db.flush()
        for name in ("retained", "cleared-after-backup"):
            save_realtime_draft(db, owner_user_id=user.id, project=project,
                client_session_id=name.ljust(20, "_"), revision=1,
                committed_segments=["SYNTHETIC_RESTORE_TEXT"], partial="", settings=Settings(), now=now)
        db.add(Session(user_id=user.id, token_hash=token_hash(OLD_SESSION_TOKEN), csrf_hash="c" * 64,
            expires_at=now + timedelta(days=1), reauthenticated_at=now))
        db.add(TrustedDevice(user_id=user.id, token_hash="t" * 64, expires_at=now + timedelta(days=30)))
        db.commit()
        for table in Base.metadata.sorted_tables:
            for row in db.execute(select(table)).mappings():
                names = ",".join('"' + col.name + '"' for col in table.columns)
                values = ",".join(_literal(row[col.name]) for col in table.columns)
                statements.append(f'INSERT INTO "{table.name}" ({names}) VALUES ({values});')
        ciphertexts = sorted(row.hex() for row in db.scalars(select(RealtimeTranscriptDraft.ciphertext)))
    engine.dispose()
    return "\n".join(statements).encode(), ciphertexts, dialect.dialect


class OwnedNetwork:
    """An internal bridge accessible only to its containers and the Linux host."""
    def __init__(self, nonce):
        self.nonce = nonce
        self.name = f"studio-recovery-{nonce}"
        self.network_id = None
        self.containers = set()

    def verify(self):
        if not self.network_id or not re.fullmatch(r"[a-f0-9]{64}", self.network_id):
            raise DrillFailure("drill_network_identity_invalid")
        record = json.loads(_run(["docker", "network", "inspect", self.network_id]))[0]
        if (record.get("Name") != self.name or record.get("Id") != self.network_id
            or record.get("Driver") != "bridge" or record.get("Internal") is not True
            or record.get("Labels", {}).get(LABEL) != self.nonce
            or set(record.get("Containers", {})) - self.containers):
            raise DrillFailure("drill_network_boundary_invalid")
        return record

    def start(self):
        try:
            self.network_id = _run(["docker", "network", "create", "--internal", "--driver", "bridge",
                "--label", f"{LABEL}={self.nonce}", self.name]).decode().strip()
        except DrillFailure:
            try:
                self.network_id = json.loads(_run(["docker", "network", "inspect", self.name]))[0]["Id"]
                self.verify()
            except (DrillFailure, ValueError, KeyError, IndexError):
                raise DrillFailure("ambiguous_network_create_needs_identity_review") from None
            raise
        self.verify()

    def close(self):
        if self.network_id:
            self.verify()
            _run(["docker", "network", "rm", self.network_id])
            self.network_id = None


class OwnedPostgres:
    def __init__(self, image_id, nonce, role, network=None, *, data_mount="/var/lib/postgresql/data"):
        if data_mount not in {"/var/lib/postgresql/data", "/var/lib/postgresql"}:
            raise DrillFailure("drill_postgres_data_mount_invalid")
        self.data_mount = data_mount
        self.image_id, self.nonce, self.role = image_id, nonce, role
        self.network = network
        self.container_id = None

    def verify(self):
        if not self.container_id or not re.fullmatch(r"[a-f0-9]{64}", self.container_id):
            raise DrillFailure("drill_container_identity_invalid")
        record = json.loads(_run(["docker", "inspect", self.container_id]))[0]
        host = record["HostConfig"]
        if self.network:
            self.network.verify()
        ports = host.get("PortBindings") or {}
        if ports:
            raise DrillFailure("drill_container_port_boundary_invalid")
        if (record["Image"] != self.image_id or record["Config"].get("Labels", {}).get(LABEL) != self.nonce
            or record.get("Name") != f"/studio-recovery-{self.nonce}-{self.role}"
            or host["NetworkMode"] != (self.network.name if self.network else "none") or not host["ReadonlyRootfs"]
            or host.get("Binds")
            or "ALL" not in host.get("CapDrop", [])
            or not any(value.startswith("no-new-privileges") for value in host.get("SecurityOpt", []))
            or any(mount.get("Type") != "tmpfs" for mount in record.get("Mounts", []))):
            raise DrillFailure("drill_container_boundary_invalid")

    def start(self):
        data = "rw,size=268435456,uid=999,gid=999,mode=0700"
        try:
            self.container_id = _run(["docker", "create", "--pull=never",
            "--name", f"studio-recovery-{self.nonce}-{self.role}", "--label", f"{LABEL}={self.nonce}",
            "--network", self.network.name if self.network else "none",
            "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--user", "999:999", "--memory", "384m", "--cpus", "1", "--pids-limit", "128",
            "--tmpfs", f"{self.data_mount}:{data}", "--tmpfs", "/var/run/postgresql:rw,uid=999,gid=999,mode=0700",
            "--tmpfs", "/tmp:rw,size=16777216,mode=1777", "--env", "POSTGRES_HOST_AUTH_METHOD=trust",
            "--env", "POSTGRES_USER=studio_drill", "--env", "POSTGRES_DB=studio_drill",
                self.image_id, "postgres", "-c", "shared_buffers=16MB", "-c", "max_connections=10"]).decode().strip()
        except DrillFailure:
            # A timed-out create can still have succeeded. Recover the exact
            # nonce/name, then verify all boundaries before finally removing it.
            try:
                records = json.loads(_run(["docker", "inspect", f"studio-recovery-{self.nonce}-{self.role}"]))
                self.container_id = records[0]["Id"]
                if self.network:
                    self.network.containers.add(self.container_id)
                self.verify()
            except (DrillFailure, ValueError, KeyError, IndexError):
                raise DrillFailure("ambiguous_create_needs_identity_review") from None
            raise
        if self.network:
            self.network.containers.add(self.container_id)
        self.verify()
        _run(["docker", "start", self.container_id])
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            try:
                if self.exec(["cat", "/proc/1/comm"]).decode().strip() != "postgres":
                    time.sleep(.2)
                    continue
                self.exec(["pg_isready", "-U", "studio_drill", "-d", "studio_drill"])
                return
            except DrillFailure:
                time.sleep(.2)
        raise DrillFailure("drill_postgres_not_ready")

    def exec(self, args, *, input=None):
        self.verify()
        return _run(["docker", "exec", *( ["-i"] if input is not None else []), self.container_id, *args], input=input)

    def sql(self, sql):
        return self.exec(["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-U", "studio_drill", "-d", "studio_drill"], input=sql)

    def application_url(self):
        self.verify()
        if not self.network or self.role != "restore":
            raise DrillFailure("drill_application_target_not_enabled")
        record = json.loads(_run(["docker", "inspect", self.container_id]))[0]
        # Internal bridges do not publish host ports. The Linux CI host reaches
        # the container directly; accept only its verified owned-network IPv4.
        networks = record["NetworkSettings"].get("Networks", {})
        if set(networks) != {self.network.name}:
            raise DrillFailure("drill_application_network_invalid")
        endpoint = networks[self.network.name]
        if endpoint.get("NetworkID") != self.network.network_id:
            raise DrillFailure("drill_application_network_invalid")
        network_record = self.network.verify()
        try:
            address = ipaddress.IPv4Address(endpoint.get("IPAddress", ""))
            subnets = [ipaddress.IPv4Network(config["Subnet"])
                for config in network_record.get("IPAM", {}).get("Config", [])]
        except (ValueError, TypeError):
            raise DrillFailure("drill_application_address_invalid") from None
        if (not address.is_private or address.is_loopback or address.is_link_local
            or not any(1 <= subnet.prefixlen <= 30 and address in subnet
                and address not in (subnet.network_address, subnet.broadcast_address) for subnet in subnets)
            or any(record["NetworkSettings"].get("Ports", {}).values())):
            raise DrillFailure("drill_application_address_invalid")
        return f"postgresql+psycopg://studio_drill@{address}:5432/studio_drill"

    def close(self):
        if self.container_id:
            self.verify()
            _run(["docker", "rm", "--force", self.container_id])
            self.container_id = None


def compare_recovery_targets(report, *, rpo_seconds, rto_seconds):
    """Compare measured loss window; quarantine is only a lower bound for RTO."""
    for value in (rpo_seconds, rto_seconds):
        if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
            raise DrillFailure("recovery_target_invalid")
    age = report.get("incident_snapshot_age_seconds")
    elapsed = report.get("restore_to_quarantine_seconds")
    for value in (age, elapsed):
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise DrillFailure("recovery_measurement_invalid")
    rpo_pass = age <= rpo_seconds
    # A restore already over budget fails it; a fast quarantine cannot prove
    # successful full reactivation, deletion reconciliation or service health.
    rto_overrun = elapsed > rto_seconds
    application_elapsed = report.get("synthetic_application_recovery_seconds")
    application_result = "PENDING"
    if application_elapsed is not None:
        if (type(application_elapsed) not in (int, float) or not math.isfinite(application_elapsed)
            or application_elapsed < elapsed or report.get("synthetic_application_access_result") != "PASS"):
            raise DrillFailure("recovery_application_measurement_invalid")
        application_result = "PASS" if application_elapsed <= rto_seconds else "FAIL"
    failed = not rpo_pass or rto_overrun or application_result == "FAIL"
    return {"result": "FAIL" if failed else "PASS" if application_result == "PASS" else "PARTIAL",
        "rpo_target_seconds": rpo_seconds, "rto_target_seconds": rto_seconds,
        "synthetic_loss_window_result": "PASS" if rpo_pass else "FAIL",
        "full_recovery_time_result": "FAIL" if rto_overrun else "PENDING",
        "full_recovery_time_reason": "quarantine_only_no_service_reactivation" if application_result == "PENDING" else "synthetic_application_only_production_unverified",
        "synthetic_application_time_result": application_result,
        "production_rpo_rto_verified": False}


def rehearse(*, application_probe=None):
    image_id = _run(["docker", "image", "inspect", "postgres:17", "--format", "{{.Id}}"] ).decode().strip()
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image_id):
        raise DrillFailure("cached_postgres_image_identity_invalid")
    nonce = uuid.uuid4().hex
    network = OwnedNetwork(nonce) if application_probe else None
    source, target = OwnedPostgres(image_id, nonce, "source", network), OwnedPostgres(image_id, nonce, "restore", network)
    schema, expected_ciphertexts, dialect = fixture_sql()
    try:
        if network:
            network.start()
        source.start()
        source.sql(schema)
        captured = datetime.now(timezone.utc)
        dump = source.exec(["pg_dump", "-U", "studio_drill", "-d", "studio_drill", "--format=custom", "--no-owner"])
        if not dump.startswith(b"PGDMP"):
            raise DrillFailure("invalid_custom_dump")
        # A deletion occurring after backup is intentionally absent from it.
        source.sql(("DELETE FROM realtime_transcript_drafts WHERE client_session_id=" + _literal(CLEARED_SESSION_ID) + ";").encode())
        if source.sql(b"SELECT count(*) FROM realtime_transcript_drafts;").decode().strip() != "1":
            raise DrillFailure("post_backup_deletion_not_applied")
        source.sql(b"UPDATE projects SET title='Synthetic changed after snapshot';")
        if source.sql(b"SELECT count(*) FROM projects WHERE title='Synthetic changed after snapshot';").decode().strip() != "1":
            raise DrillFailure("post_backup_update_not_applied")
        incident = time.monotonic()
        incident_snapshot_age = (datetime.now(timezone.utc) - captured).total_seconds()
        target.start()
        target.exec(["pg_restore", "-U", "studio_drill", "-d", "studio_drill", "--no-owner", "--exit-on-error"], input=dump)
        restored = target.sql(b"SELECT encode(ciphertext,'hex') FROM realtime_transcript_drafts ORDER BY encode(ciphertext,'hex');").decode().splitlines()
        if restored != expected_ciphertexts:
            raise DrillFailure("restored_encrypted_text_mismatch")
        if target.sql(b"SELECT count(*) FROM projects WHERE title='Synthetic restore';").decode().strip() != "1":
            raise DrillFailure("restored_metadata_snapshot_mismatch")
        now = datetime.now(timezone.utc)
        quarantine = "BEGIN;\n" + "\n".join(str(statement.compile(dialect=dialect,
            compile_kwargs={"literal_binds": True})) + ";" for statement in quarantine_statements(now)) + "\nCOMMIT;"
        target.sql(quarantine.encode())
        counts = target.sql(b"SELECT count(*) FROM users WHERE status='active'; SELECT count(*) FROM projects WHERE archived_at IS NULL; SELECT count(*) FROM sessions WHERE revoked_at IS NULL; SELECT count(*) FROM trusted_devices WHERE revoked_at IS NULL;").decode().splitlines()
        if counts != ["0"] * 4:
            raise DrillFailure("restored_copy_not_quarantined")
        report = {"result": "PASS", "image_id": image_id, "fixture": "synthetic_current_model_schema",
            "encrypted_drafts_restored": len(restored), "deleted_after_backup_reactivated": 0,
            "post_snapshot_metadata_updates_missing_from_restore": 1,
            "restore_to_quarantine_seconds": round(time.monotonic() - incident, 3),
            "snapshot_age_seconds": round((now - captured).total_seconds(), 3),
            "incident_snapshot_age_seconds": round(incident_snapshot_age, 3),
            "automatic_activation": False, "production_rpo_rto_verified": False,
            "limits": "No production snapshot/storage/Google/provider call; activation needs current deletion evidence."}
        if application_probe:
            # This current inventory is read from the separately verified source,
            # not reconstructed from a stale snapshot or guessed in production.
            current = source.sql(b"SELECT client_session_id FROM realtime_transcript_drafts ORDER BY client_session_id;").decode().splitlines()
            if current != ["retained".ljust(20, "_")]:
                raise DrillFailure("synthetic_current_deletion_inventory_invalid")
            application_probe(target, tuple(current))
            report["synthetic_application_access_result"] = "PASS"
            report["synthetic_application_recovery_seconds"] = round(time.monotonic() - incident, 3)
        report["target_comparison"] = compare_recovery_targets(report,
            rpo_seconds=PERSONAL_RPO_SECONDS, rto_seconds=PERSONAL_RTO_SECONDS)
        if report["target_comparison"]["result"] == "FAIL":
            raise DrillFailure("synthetic_recovery_target_exceeded")
        return report
    finally:
        # Always attempt both owned removals; never delete an unverified target.
        failures = []
        for container in (target, source):
            try:
                container.close()
            except DrillFailure as exc:
                failures.append(str(exc))
        if network:
            try:
                network.close()
            except DrillFailure as exc:
                failures.append(str(exc))
        if failures:
            raise DrillFailure("isolated_restore_cleanup_requires_attention")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rpo-seconds", type=float)
    parser.add_argument("--rto-seconds", type=float)
    args = parser.parse_args()
    if (args.rpo_seconds is None) != (args.rto_seconds is None):
        parser.error("Both owner-selected RPO and RTO must be supplied together")
    try:
        if args.rpo_seconds is not None:
            # Reject invalid targets before starting any owned container.
            compare_recovery_targets({"incident_snapshot_age_seconds": 0,
                "restore_to_quarantine_seconds": 0}, rpo_seconds=args.rpo_seconds, rto_seconds=args.rto_seconds)
        report = rehearse()
        if args.rpo_seconds is not None:
            report["target_comparison"] = compare_recovery_targets(report,
                rpo_seconds=args.rpo_seconds, rto_seconds=args.rto_seconds)
        print(json.dumps(report, ensure_ascii=False))
        if report.get("target_comparison", {}).get("result") == "FAIL":
            raise SystemExit(1)
    except DrillFailure as exc:
        print(json.dumps({"result": "FAIL", "reason": str(exc)}))
        raise SystemExit(1)
