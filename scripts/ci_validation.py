"""Secretless CI selection, bounded identity proof and trusted-main CD gate.

Reuse concerns test results only: no executable PR artifact reaches deployment.
Any unavailable or ambiguous reuse evidence falls back to a complete suite.
"""
from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import urllib.error
import urllib.parse
import urllib.request
import zipfile

REPOSITORY = "Just9120/voiceops-studio"
WORKFLOW = ".github/workflows/ci.yml"
PROOF_NAME = "ci-validation-identity"
CONTEXT_FILES = (WORKFLOW, ".github/workflows/studio-ci.yml", "scripts/ci_validation.py")
SUITE_RUNNER_OUTPUTS = {
    "checks": "ROOT_RUNNER_JSON",
    "studio-validation / studio": "STUDIO_RUNNER_JSON",
    "studio-validation / browser-e2e": "BROWSER_RUNNER_JSON",
    "release-rehearsal": "REHEARSAL_RUNNER_JSON",
}
SHA = re.compile(r"^[0-9a-f]{40}$")


def git(*args: str) -> str:
    return subprocess.check_output(["git", *args], text=True).strip()


def validation_context() -> str:
    digest = hashlib.sha256()
    for name in CONTEXT_FILES:
        digest.update(name.encode())
        digest.update(Path(name).read_bytes())
    digest.update(json.dumps(runner_context(), sort_keys=True).encode())
    return digest.hexdigest()


def runner_context() -> dict:
    return {key: os.environ.get(key) for key in ("RUNNER_OS", "RUNNER_ARCH", "ImageOS", "ImageVersion")}


class NoCredentialRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urllib.parse.urlparse(newurl)
        if parsed.scheme != "https" or not parsed.hostname or not (
            parsed.hostname.endswith(".blob.core.windows.net")
            or parsed.hostname.endswith(".actions.githubusercontent.com")
            or parsed.hostname in {"api.github.com", "github.com"}
        ):
            raise ValueError("untrusted artifact redirect")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected:
            redirected.remove_header("Authorization")
        return redirected


class GitHub:
    def request(self, path: str, *, binary: bool = False):
        # The only authenticated origin is fixed; never accept an artifact URL.
        if not path.startswith("/") or ".." in path or "?" == path:
            raise ValueError("invalid API path")
        req = urllib.request.Request("https://api.github.com" + path, headers={
            "Authorization": "Bearer " + os.environ["GH_TOKEN"],
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        })
        limit = 1_048_576 if binary else 4_194_304
        with urllib.request.build_opener(NoCredentialRedirect()).open(req, timeout=25) as response:
            data = response.read(limit + 1)
        if len(data) > limit:
            raise ValueError("oversized API evidence")
        return data if binary else json.loads(data)

    def pages(self, suffix: str, key: str | None = None):
        separator = "&" if "?" in suffix else "?"
        # Never treat a truncated result as complete; fallback/fail closed.
        for page in range(1, 11):
            data = self.request(f"/repos/{REPOSITORY}/{suffix}{separator}per_page=100&page={page}")
            rows = data[key] if key else data
            yield from rows
            if len(rows) < 100:
                return
        raise ValueError("evidence pagination exceeds bound")


def required_run(api: GitHub, run: dict, sha: str, event: str, *, attempt: int | None = None) -> bool:
    if not (SHA.fullmatch(sha) and run.get("head_sha") == sha
            and run.get("event") == event and run.get("status") == "completed"
            and run.get("conclusion") == "success"
            and run.get("path", "").split("@")[0] == WORKFLOW
            and run.get("repository", {}).get("full_name") == REPOSITORY
            and run.get("head_repository", {}).get("full_name") == REPOSITORY):
        return False
    run_path = f"actions/runs/{int(run['id'])}"
    jobs_path = f"{run_path}/jobs?filter=latest" if attempt is None else f"{run_path}/attempts/{attempt}/jobs"
    jobs = list(api.pages(jobs_path, "jobs"))
    gates = [job for job in jobs if job.get("name") == "ci-required"]
    return len(gates) == 1 and gates[0].get("conclusion") == "success"


def read_proof(api: GitHub, run_id: int, attempt: int) -> dict:
    artifacts = list(api.pages(f"actions/runs/{run_id}/artifacts", "artifacts"))
    proofs = [a for a in artifacts if a.get("name") == f"{PROOF_NAME}-{attempt}" and not a.get("expired")]
    if len(proofs) != 1 or proofs[0].get("size_in_bytes", 0) > 65_536:
        raise ValueError("missing or ambiguous validation proof")
    data = api.request(f"/repos/{REPOSITORY}/actions/artifacts/{int(proofs[0]['id'])}/zip", binary=True)
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = archive.infolist()
        if len(entries) != 1 or entries[0].filename != "identity.json" or entries[0].file_size > 16_384:
            raise ValueError("invalid proof archive")
        proof = json.loads(archive.read(entries[0]))
        if not isinstance(proof, dict):
            raise ValueError("invalid validation proof")
        return proof


def verify_reuse(api: GitHub, target: str) -> tuple[int, int] | None:
    # A label such as ubuntu-latest is insufficient when the host image changes.
    current_runner = runner_context()
    if not SHA.fullmatch(target) or not all(current_runner.values()):
        return None
    target_commit = api.request(f"/repos/{REPOSITORY}/git/commits/{target}")
    parents = target_commit.get("parents", [])
    if len(parents) != 1:  # squash/rebase only; merge commits use full validation
        return None
    base = parents[0]["sha"]
    tree = target_commit["tree"]["sha"]
    if not SHA.fullmatch(base):
        return None
    prs = [pr for pr in api.pages(f"commits/{target}/pulls")
           if pr.get("merged_at") and pr.get("merge_commit_sha") == target
           and pr.get("base", {}).get("ref") == "main"
           and pr.get("head", {}).get("repo", {}).get("full_name") == REPOSITORY]
    if len(prs) != 1 or not SHA.fullmatch(str(prs[0]["head"].get("sha", ""))):
        return None
    head = prs[0]["head"]["sha"]
    runs = list(api.pages(f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={head}", "workflow_runs"))
    if not runs:
        return None
    run_numbers = [run.get("run_number") for run in runs]
    if any(type(number) is not int or number < 1 for number in run_numbers) or len(set(run_numbers)) != len(runs):
        return None
    # A newer incomplete or unsuccessful run invalidates the reuse decision.
    latest = max(runs, key=lambda run: run["run_number"])
    run_id = latest.get("id")
    attempt = latest.get("run_attempt")
    if (type(run_id) is not int or run_id < 1 or type(attempt) is not int or attempt < 1
            or not required_run(api, latest, head, "pull_request", attempt=attempt)):
        return None
    proof = read_proof(api, run_id, attempt)
    if not (proof.get("schema") == 2 and proof.get("mode") == "full"
            and proof.get("run_id") == run_id and proof.get("run_attempt") == attempt
            and proof.get("repository") == REPOSITORY and proof.get("head") == head
            and proof.get("base") == base and proof.get("tree") == tree
            and proof.get("runner") == current_runner
            and proof.get("context") == validation_context()
            and SHA.fullmatch(str(proof.get("checkout", "")))):
        return None
    checked = api.request(f"/repos/{REPOSITORY}/git/commits/{proof['checkout']}")
    if checked["tree"]["sha"] != tree or {p["sha"] for p in checked.get("parents", [])} != {base, head}:
        return None
    # The selector and all reuse-eligible suites share an explicitly pinned
    # runner label. Require each selected job's actual OS/arch/image identity.
    # A rolling image change or incomplete evidence still forces a full run.
    expected_jobs = required_runner_jobs(changed_paths(base, target))
    if not expected_jobs or proof.get("suite_runners") != dict.fromkeys(expected_jobs, current_runner):
        return None
    # A re-run could have started while the proof was being downloaded.
    observed = api.request(f"/repos/{REPOSITORY}/actions/runs/{run_id}")
    if any(observed.get(field) != latest.get(field) for field in
           ("id", "run_number", "run_attempt", "head_sha", "status", "conclusion")):
        return None
    return run_id, attempt


def changed_paths(base: str, target: str) -> list[str]:
    # A move into docs still deletes executable input at the old path.
    return git("diff", "--no-renames", "--name-only", "-z", base, target).rstrip("\0").split("\0")


def select(paths: list[str]) -> tuple[bool, bool]:
    def prose(path: str) -> bool:
        return (path.startswith("docs/") and path.endswith(".md")) or path in {"README.md", "AGENTS.md"}

    if paths and all(map(prose, paths)):
        return False, False
    root_only = {"voiceops_batch.py", "voiceops_realtime.py", "colab_stt_transport.py"}
    # Shared config and unclassified inputs require both suites.
    return True, not paths or any(
        not prose(p) and p not in root_only and not p.startswith("notebooks/") for p in paths
    )


def output(**values) -> None:
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as file:
        for key, value in values.items():
            file.write(f"{key}={str(value).lower() if isinstance(value, bool) else value}\n")


def requires_release_rehearsal(paths: list[str]) -> bool:
    return any(path.startswith("apps/studio-api/alembic/versions/") or path in {
        "deploy/studio/database-roles.sql", "deploy/studio/worker-db-role.sql",
        "scripts/rehearse_studio_release.py",
    } for path in paths)


def required_runner_jobs(paths: list[str]) -> set[str]:
    root, studio = select(paths)
    if not root:
        return set()
    jobs = {"checks"}
    if studio:
        jobs.update({"studio-validation / studio", "studio-validation / browser-e2e"})
        if requires_release_rehearsal(paths):
            jobs.add("release-rehearsal")
    return jobs


def plan(api: GitHub, event: dict) -> None:
    mode, reason, reused = "full", "applicable suites", None
    event_name = os.environ["GITHUB_EVENT_NAME"]
    dispatch_inputs = event.get("inputs") or {}
    regression_sha = os.environ.get("FULL_REGRESSION_SHA", "")
    rehearsal = storage = False
    baseline = None
    if event_name == "push":
        try:
            reused = verify_reuse(api, os.environ["GITHUB_SHA"])
            if not reused:
                reason = "full suites: equivalent successful PR/source/runner proof not established"
        except (ValueError, KeyError, OSError, subprocess.CalledProcessError, zipfile.BadZipFile):
            reason = "reuse evidence unavailable: full validation"
    if regression_sha or "expected_sha" in dispatch_inputs:
        if (
            event_name != "workflow_dispatch"
            or dispatch_inputs.get("expected_sha") != regression_sha
            or os.environ.get("GITHUB_REPOSITORY") != REPOSITORY
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or not SHA.fullmatch(regression_sha)
            or os.environ.get("GITHUB_SHA") != regression_sha
            or git("rev-parse", "HEAD").strip() != regression_sha
            or api.request(f"/repos/{REPOSITORY}/git/ref/heads/main")["object"]["sha"] != regression_sha
        ):
            raise ValueError("full regression requires the exact current main SHA")
        baseline = git("rev-parse", "HEAD^1").strip()
        root = studio = rehearsal = storage = True
        mode, reason = "full_regression", f"full regression of main {regression_sha}"
    elif event_name == "workflow_dispatch":
        profile = dispatch_inputs.get("profile", "studio")
        if profile != "studio":
            raise ValueError("unsupported manual CI profile")
        root, studio = False, True
        mode, reason = "studio_manual", "manual Studio validation"
    elif reused:
        root = studio = False
        mode, reason = "reused", f"equivalent full PR validation run {reused[0]} attempt {reused[1]}"
    else:
        base = (event.get("before") if event_name == "push"
                else event.get("pull_request", {}).get("base", {}).get("sha"))
        if not base or not SHA.fullmatch(base) or base == "0" * 40:
            raise ValueError("validation base unavailable")
        paths = changed_paths(base, "HEAD")
        root, studio = select(paths)
        if not root:
            mode, reason = "docs", "recognized Markdown-only changes; lightweight checks required"
        rehearsal = requires_release_rehearsal(paths)
        if rehearsal and event_name == "push":
            baseline = base
        storage = bool({
            "scripts/copy_studio_volume.sh",
            "scripts/rehearse_studio_postgres_major.py",
            "scripts/rehearse_studio_volume_transfer.py",
        }.intersection(paths))
    output(root=root, studio=studio, mode=mode, rehearsal=rehearsal, storage=storage)
    if baseline is not None:
        output(baseline=baseline)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as file:
        file.write(f"## Validation selection\n\n{reason}. Root: {root}; Studio: {studio}.\n")


def proof(event: dict, mode: str) -> None:
    pr = event.get("pull_request", {})
    runners = {job: json.loads(os.environ[key]) for job, key in SUITE_RUNNER_OUTPUTS.items() if os.environ.get(key)}
    data = dict(schema=2, mode=mode, repository=REPOSITORY,
                run_id=int(os.environ["GITHUB_RUN_ID"]), run_attempt=int(os.environ["GITHUB_RUN_ATTEMPT"]),
                checkout=git("rev-parse", "HEAD"),
                tree=git("rev-parse", "HEAD^{tree}"), context=validation_context(),
                runner=runner_context(),
                suite_runners=runners,
                head=pr.get("head", {}).get("sha"), base=pr.get("base", {}).get("sha"))
    Path(os.environ["RUNNER_TEMP"], "identity.json").write_text(json.dumps(data), encoding="utf-8")


def deploy_gate(api: GitHub, event: dict) -> None:
    if os.environ["GITHUB_REPOSITORY"] != REPOSITORY:
        raise ValueError("foreign repository")
    main = api.request(f"/repos/{REPOSITORY}/git/ref/heads/main")["object"]["sha"]
    if os.environ["GITHUB_EVENT_NAME"] == "workflow_run":
        run_id = event["workflow_run"]["id"]
        run = api.request(f"/repos/{REPOSITORY}/actions/runs/{int(run_id)}")
        valid = run.get("head_branch") == "main" and required_run(api, run, main, "push")
    else:
        if os.environ["GITHUB_REF"] != "refs/heads/main" or os.environ["GITHUB_SHA"] != main:
            raise ValueError("manual deployment requires current main")
        valid = any(r.get("head_branch") == "main" and required_run(api, r, main, "push")
                    for r in api.pages(f"actions/workflows/ci.yml/runs?event=push&head_sha={main}", "workflow_runs"))
    if not valid:
        raise ValueError("current main lacks successful required CI; deployment denied")
    output(revision=main)


def metrics(api: GitHub) -> None:
    run_id = int(os.environ["GITHUB_RUN_ID"])
    jobs = list(api.pages(f"actions/runs/{run_id}/jobs?filter=all", "jobs"))
    durations = []
    def stamp(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    for job in jobs:
        if job.get("started_at") and job.get("completed_at"):
            durations.append((stamp(job["completed_at"]) - stamp(job["started_at"])).total_seconds())
    starts = [stamp(j["started_at"]) for j in jobs if j.get("started_at")]
    finishes = [stamp(j["completed_at"]) for j in jobs if j.get("completed_at")]
    elapsed = (max(finishes) - min(starts)).total_seconds() if starts and finishes else 0
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as file:
        file.write(f"\n## CI cost snapshot\n\nCompleted job runner seconds: {sum(durations):.0f}; elapsed to last completed job: {elapsed:.0f}s. Excludes this running report job; includes prior attempts.\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("plan", "proof", "deploy-gate", "metrics", "runner-context"))
    parser.add_argument("--mode", default="full")
    args = parser.parse_args()
    event = json.loads(Path(os.environ["GITHUB_EVENT_PATH"]).read_text(encoding="utf-8"))
    if args.command == "runner-context":
        output(runner=json.dumps(runner_context(), sort_keys=True, separators=(",", ":")))
    elif args.command == "proof":
        proof(event, args.mode)
    elif args.command == "plan":
        plan(GitHub(), event)
    elif args.command == "deploy-gate":
        deploy_gate(GitHub(), event)
    else:
        metrics(GitHub())
