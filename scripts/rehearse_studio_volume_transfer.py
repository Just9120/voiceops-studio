"""Exercise the same-volume-format Studio transfer using disposable Docker fixtures."""
from contextlib import ExitStack
import hashlib
from pathlib import Path
import subprocess
import time
from uuid import uuid4

import yaml

from rehearse_studio_postgres_major import image_id
from rehearse_studio_restore import DrillFailure, ROOT, _run


COPY = Path(__file__).with_name("copy_studio_volume.sh")
MOUNT = "/var/lib/postgresql"
ROW = b"INSERT INTO transfer_probe VALUES (7, 'voiceops');"


def start_postgres(cleanup, name, volume, image):
    _run(["docker", "run", "--detach", "--pull", "never", "--network", "none",
          "--name", name, "--mount", f"type=volume,src={volume},dst={MOUNT},volume-nocopy",
          "-e", "POSTGRES_USER=studio", "-e", "POSTGRES_DB=studio",
          "-e", "POSTGRES_PASSWORD=synthetic-volume-rehearsal", image], timeout=45)
    cleanup.callback(_run, ["docker", "rm", "-f", name])
    for _ in range(40):
        ready = subprocess.run(["docker", "exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "studio", "-d", "studio"],
                               capture_output=True, timeout=5)
        if ready.returncode == 0:
            return
        time.sleep(0.5)
    raise DrillFailure("storage_transfer_postgres_not_ready")


def sql(name, query, *, role="studio"):
    return _run(["docker", "exec", "-i", name, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1",
                 "-U", role, "-d", "studio"], input=query).strip()


def invoke_copy(source, target, image, *, error=None):
    command = ["bash", str(COPY), source, target, image]
    if error is None:
        _run(command, timeout=90)
        return
    result = subprocess.run(command, capture_output=True, timeout=25)
    if result.returncode != error:
        raise DrillFailure("storage_transfer_did_not_enforce_copy_precondition")


def rehearsal():
    config = yaml.safe_load((ROOT / "deploy/studio/compose.platform.yml").read_bytes())
    image = image_id(config["services"]["postgres"]["image"])
    prefix = f"voiceops-transfer-drill-{uuid4().hex}"
    with ExitStack() as cleanup:
        volumes = {}
        for kind in ("pg-source", "pg-target", "companion-source", "companion-target"):
            volume = f"{prefix}-{kind}"
            _run(["docker", "volume", "create", "--label", f"voiceops.rehearsal={prefix}", volume])
            cleanup.callback(_run, ["docker", "volume", "rm", volume])
            volumes[kind] = volume
        source, target = (f"{prefix}-{role}-postgres" for role in ("source", "target"))
        start_postgres(cleanup, source, volumes["pg-source"], image)
        sql(source, b"CREATE TABLE transfer_probe(id int PRIMARY KEY, title text);"
            b"CREATE ROLE studio_worker LOGIN; GRANT SELECT ON transfer_probe TO studio_worker;" + ROW)
        cluster_query = b"SELECT system_identifier FROM pg_control_system();"
        cluster_id = sql(source, cluster_query)
        if not cluster_id.isdigit():
            raise DrillFailure("storage_transfer_source_cluster_id_invalid")
        invoke_copy(volumes["pg-source"], volumes["pg-target"], image, error=4)
        _run(["docker", "stop", "--time", "30", source], timeout=40)
        invoke_copy(volumes["pg-source"], volumes["pg-target"], image)
        invoke_copy(volumes["pg-source"], volumes["pg-target"], image, error=6)
        start_postgres(cleanup, target, volumes["pg-target"], image)
        if sql(target, cluster_query) != cluster_id:
            raise DrillFailure("storage_transfer_cluster_id_changed")
        if sql(target, b"SELECT * FROM transfer_probe;", role="studio_worker") != b"7|voiceops":
            raise DrillFailure("storage_transfer_data_or_role_mismatch")

        companion = b"synthetic Companion release payload\n"
        for kind, script, payload in (
            ("companion-source", "cat > /asset/VoiceOpsCompanion-Setup.exe", companion),
            ("companion-target", "sha256sum /asset/VoiceOpsCompanion-Setup.exe", None),
        ):
            if kind == "companion-target":
                invoke_copy(volumes["companion-source"], volumes[kind], image)
            output = _run(["docker", "run", "--rm", "-i", "--network", "none", "--pull", "never",
                           "--entrypoint", "/bin/sh", "--mount",
                           f"type=volume,src={volumes[kind]},dst=/asset,volume-nocopy",
                           image, "-ec", script], input=payload)
            if kind == "companion-target" and output.split()[0].decode() != hashlib.sha256(companion).hexdigest():
                raise DrillFailure("storage_transfer_companion_hash_mismatch")
    print("VOICEOPS_VOLUME_TRANSFER_REHEARSAL_OK")


if __name__ == "__main__":
    rehearsal()
