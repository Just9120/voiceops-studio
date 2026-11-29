"""Select Studio services from their running revisions to trusted main."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import subprocess

from scripts.ci_validation import SHA, git, output


def changed_paths(baseline: str, candidate: str, component: str) -> list[str]:
    if not SHA.fullmatch(baseline):
        raise ValueError(f"{component}: running revision unavailable")
    ancestor = subprocess.run(
        ["git", "merge-base", "--is-ancestor", baseline, candidate],
        capture_output=True, check=False,
    )
    if ancestor.returncode != 0:
        raise ValueError(f"{component}: running revision is not on candidate history")
    raw = subprocess.check_output(
        ["git", "diff", "--no-renames", "--name-only", "-z", baseline, candidate],
    )
    return os.fsdecode(raw).split("\0")


def parse_revisions(raw: str) -> dict[str, str]:
    revisions = {}
    for line in raw.splitlines():
        component, separator, revision = line.partition("=")
        if (not separator or component not in {"web", "api", "worker"} or component in revisions
                or (revision != "unavailable" and not SHA.fullmatch(revision))):
            raise ValueError("invalid Studio runtime revision snapshot")
        revisions[component] = revision
    if set(revisions) != {"web", "api", "worker"}:
        raise ValueError("incomplete Studio runtime revision snapshot")
    return revisions


def select(event: str, component: str, *, automatic: bool, migrations: bool,
           candidate: str, runtime_snapshot: str) -> dict[str, str | bool]:
    if not SHA.fullmatch(candidate) or git("rev-parse", "HEAD") != candidate:
        raise ValueError("checkout is not the trusted deployment candidate")
    decision = dict(web=False, api=False, migration_release=False, worker=False,
                    web_reason="not_selected", api_reason="not_selected",
                    migration_reason="not_selected", worker_reason="not_selected",
                    web_base="not_read", api_base="not_read", worker_base="not_read")
    if event == "workflow_dispatch":
        if component == "migration":
            decision.update(
                migration_release=migrations,
                api_reason="migration_release_selected" if migrations else "manual_migration_required",
                migration_reason="manual_selection_approval_required" if migrations else "manual_migration_release_disabled",
            )
        elif component in {"web", "api", "worker"}:
            decision.update({component: True, f"{component}_reason": "manual_selection"})
        else:
            raise ValueError("unsupported manual deployment component")
        return decision
    if event != "workflow_run":
        raise ValueError("unsupported deployment event")
    if not automatic:
        decision.update(dict.fromkeys(
            ("web_reason", "api_reason", "migration_reason", "worker_reason"), "automatic_cd_disabled",
        ))
        return decision

    revisions = parse_revisions(runtime_snapshot)
    decision.update({f"{name}_base": revision for name, revision in revisions.items()})
    web_paths = changed_paths(revisions["web"], candidate, "web")
    api_paths = changed_paths(revisions["api"], candidate, "api")
    web = any(path.startswith("apps/studio/") for path in web_paths)
    schema = any(path == "apps/studio-api/alembic.ini" or path.startswith("apps/studio-api/alembic/")
                 for path in api_paths)
    api = any(path.startswith("apps/studio-api/")
              and path not in {"apps/studio-api/studio_api/worker.py", "apps/studio-api/studio_api/worker_health.py"}
              for path in api_paths)
    decision.update(web=web, web_reason="source_changed" if web else "not_changed",
                    api=api and not schema, api_reason="source_changed" if api else "not_changed",
                    migration_reason="not_changed", worker_reason="manual_only")
    if schema:
        decision.update(
            migration_release=migrations,
            api_reason="migration_release_selected" if migrations else "manual_migration_required",
            migration_reason="source_changed_approval_required" if migrations else "automatic_migration_release_disabled",
        )
    try:
        worker_paths = changed_paths(revisions["worker"], candidate, "worker")
    except ValueError:
        decision["worker_reason"] = "manual_only_runtime_unverified"
    else:
        if any(path.startswith("apps/studio-api/") for path in worker_paths):
            decision["worker_reason"] = "manual_only_dependency_changed"
    return decision


def write_selection_summary(path: Path, decision: dict[str, str | bool]) -> None:
    lines = [
        "## Studio platform deployment selection",
        "",
        "| Component | Selected | Reason | Running base |",
        "| --- | --- | --- | --- |",
    ]
    for label, component, base in (
        ("Web", "web", "web"),
        ("API", "api", "api"),
        ("Protected migration", "migration", "api"),
        ("Worker", "worker", "worker"),
    ):
        key = "migration_release" if component == "migration" else component
        selected = "yes" if decision[key] else "no"
        lines.append(f"| {label} | {selected} | {decision[f'{component}_reason']} | {decision[f'{base}_base']} |")
    with path.open("a", encoding="utf-8") as file:
        file.write("\n".join(lines) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--revision", required=True)
    args = parser.parse_args()
    try:
        decision = select(
            os.environ["GITHUB_EVENT_NAME"], os.environ.get("COMPONENT", ""),
            automatic=os.environ.get("CD_ENABLED") == "true",
            migrations=os.environ.get("MIGRATION_ENABLED") == "true",
            candidate=args.revision, runtime_snapshot=os.environ.get("RUNTIME_REVISIONS", ""),
        )
    except (ValueError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f"Studio deployment selection failed: {exc}") from exc
    write_selection_summary(Path(os.environ["GITHUB_STEP_SUMMARY"]), decision)
    output(**decision)
