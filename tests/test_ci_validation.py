from copy import deepcopy
import importlib.util
import io
import json
import re
from pathlib import Path
from types import SimpleNamespace
import zipfile

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("ci_validation", ROOT / "scripts/ci_validation.py")
ci = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci)
TARGET, BASE, HEAD, CHECKOUT, TREE = [c * 40 for c in "abcde"]


@pytest.mark.parametrize("path", ["apps/studio-api/alembic/versions/0041_source_retention_default.py", "deploy/studio/worker-db-role.sql", "scripts/rehearse_studio_release.py"])
def test_release_rehearsal_is_selected_for_schema_roles_and_procedure_changes(path):
    assert ci.requires_release_rehearsal([path])


@pytest.mark.parametrize("path", ["docs/architecture.md", "apps/studio/src/App.tsx", "apps/studio/src/styles.css"])
def test_release_rehearsal_is_not_duplicated_for_docs_or_ui_only_changes(path):
    assert not ci.requires_release_rehearsal([path])


@pytest.fixture(autouse=True)
def known_runner_context(monkeypatch):
    for key, value in {"RUNNER_OS": "Linux", "RUNNER_ARCH": "X64", "ImageOS": "ubuntu24", "ImageVersion": "20261006.1"}.items():
        monkeypatch.setenv(key, value)
    def git_diff(*args):
        assert args == ("diff", "--no-renames", "--name-only", "-z", BASE, TARGET)
        return "voiceops_batch.py"
    monkeypatch.setattr(ci, "git", git_diff)


class API:
    def __init__(self):
        self.run = dict(id=42, head_sha=HEAD, event="pull_request", status="completed", conclusion="success",
                        run_number=15, run_attempt=1,
                        path=ci.WORKFLOW, repository={"full_name": ci.REPOSITORY},
                        head_repository={"full_name": ci.REPOSITORY}, head_branch="main")
        self.run_list = None
        self.observed = None
        self.artifact = dict(id=9, name=f"{ci.PROOF_NAME}-1", expired=False, size_in_bytes=500)
        self.job_queries = []
        self.job = dict(name="ci-required", conclusion="success")
        self.pr = dict(merged_at="2026-10-06", merge_commit_sha=TARGET,
                       base={"ref": "main"}, head={"sha": HEAD, "repo": {"full_name": ci.REPOSITORY}})
        self.proof = dict(schema=2, mode="full", run_id=42, run_attempt=1, repository=ci.REPOSITORY,
                          head=HEAD, base=BASE, tree=TREE, context=ci.validation_context(), runner=ci.runner_context(),
                          suite_runners={"checks": ci.runner_context()}, checkout=CHECKOUT)
        self.checked = dict(tree={"sha": TREE}, parents=[{"sha": BASE}, {"sha": HEAD}])

    def pages(self, suffix, key=None):
        if suffix.startswith("commits/"): return iter([self.pr])
        if suffix.endswith("artifacts"): return iter([self.artifact])
        if key == "jobs":
            self.job_queries.append(suffix)
            return iter([self.job])
        return iter([self.run] if self.run_list is None else self.run_list)

    def request(self, path, *, binary=False):
        if binary:
            data = io.BytesIO()
            with zipfile.ZipFile(data, "w") as archive:
                archive.writestr("identity.json", json.dumps(self.proof))
            return data.getvalue()
        if path.endswith(TARGET): return dict(tree={"sha": TREE}, parents=[{"sha": BASE}])
        if path.endswith(CHECKOUT): return self.checked
        if path.endswith("heads/main"): return {"object": {"sha": TARGET}}
        if "actions/runs/" in path: return self.run if self.observed is None else self.observed
        raise AssertionError(path)


def test_equivalent_squash_reuses_full_pr_validation():
    api = API()
    assert ci.verify_reuse(api, TARGET) == (42, 1)
    assert api.job_queries == ["actions/runs/42/attempts/1/jobs"]


@pytest.mark.parametrize("status,conclusion", [("completed", "failure"), ("completed", "cancelled"), ("in_progress", None)])
def test_newer_unverified_run_does_not_reuse_an_older_success(status, conclusion):
    api = API()
    api.run_list = [api.run, {**api.run, "id": 43, "run_number": 16, "status": status, "conclusion": conclusion}]
    assert ci.verify_reuse(api, TARGET) is None
    assert api.job_queries == []


def test_proof_and_required_job_must_match_the_current_attempt():
    api = API()
    api.run["run_attempt"] = 2
    with pytest.raises(ValueError, match="validation proof"):
        ci.verify_reuse(api, TARGET)
    api.artifact["name"] = f"{ci.PROOF_NAME}-2"
    assert ci.verify_reuse(api, TARGET) is None
    api.proof["run_attempt"] = 2
    assert ci.verify_reuse(api, TARGET) == (42, 2)
    assert set(api.job_queries) == {"actions/runs/42/attempts/2/jobs"}


def test_reuse_rejects_a_run_changed_during_proof_verification():
    api = API()
    api.observed = {**api.run, "run_attempt": 2, "status": "in_progress", "conclusion": None}
    assert ci.verify_reuse(api, TARGET) is None


def test_changed_or_unknown_runner_image_requires_full_suite(monkeypatch):
    api = API()
    monkeypatch.setenv("ImageVersion", "20261007.1")
    assert ci.verify_reuse(api, TARGET) is None
    monkeypatch.delenv("ImageVersion")
    assert ci.verify_reuse(api, TARGET) is None


def test_aggregate_host_cannot_substitute_for_actual_suite_hosts():
    api = API()
    api.proof["suite_runners"]["checks"] = {**ci.runner_context(), "ImageVersion": "previous-image"}
    assert ci.verify_reuse(api, TARGET) is None
    api.proof["suite_runners"] = {}
    assert ci.verify_reuse(api, TARGET) is None


def test_each_applicable_job_requires_its_own_compatible_runner_identity(monkeypatch):
    monkeypatch.setattr(ci, "git", lambda *_: "apps/studio-api/alembic/versions/next.py")
    api = API()
    roles = ("checks", "studio-validation / studio", "studio-validation / browser-e2e", "release-rehearsal")
    api.proof["suite_runners"] = {job: ci.runner_context() for job in roles}
    assert ci.verify_reuse(api, TARGET) == (42, 1)
    for job in roles:
        api.proof["suite_runners"].pop(job)
        assert ci.verify_reuse(api, TARGET) is None
        api.proof["suite_runners"][job] = {**ci.runner_context(), "ImageOS": "ubuntu26"}
        assert ci.verify_reuse(api, TARGET) is None
        api.proof["suite_runners"][job] = ci.runner_context()
    api.proof["suite_runners"]["unexpected"] = ci.runner_context()
    assert ci.verify_reuse(api, TARGET) is None


def test_reuse_eligible_job_families_use_the_same_explicit_linux_label():
    paths = {
        ci.WORKFLOW: ("selection", "checks", "release-rehearsal", "ci-required"),
        ".github/workflows/studio-ci.yml": ("studio", "browser-e2e"),
    }
    for path, jobs in paths.items():
        text = (ROOT / path).read_text(encoding="utf-8").split("jobs:\n", 1)[1]
        stanzas = dict(re.findall(r"^  ([\w-]+):\n((?:.*\n)*?)(?=^  [\w-]+:\n|\Z)", text, re.MULTILINE))
        for job in jobs:
            assert re.findall(r"^    runs-on: (.*)$", stanzas[job], re.MULTILINE) == ["ubuntu-24.04"]


@pytest.mark.parametrize("field,value", [("tree", "f" * 40), ("base", "f" * 40),
    ("context", "obsolete"), ("head", "f" * 40), ("mode", "docs"), ("mode", "studio_manual"), ("run_id", 43),
    ("repository", "attacker/repository")])
def test_reuse_rejects_different_source_context_or_identity(field, value):
    api = API(); api.proof[field] = value
    assert ci.verify_reuse(api, TARGET) is None


@pytest.mark.parametrize("field,value", [("conclusion", "failure"), ("status", "in_progress"),
    ("event", "workflow_dispatch"), ("path", ".github/workflows/other.yml"),
    ("head_sha", "f" * 40), ("head_repository", {"full_name": "attacker/fork"})])
def test_reuse_rejects_untrusted_or_unvalidated_run(field, value):
    api = API(); api.run[field] = value
    assert ci.verify_reuse(api, TARGET) is None


def test_proof_cannot_claim_arbitrary_checkout_tree_or_parent():
    api = API(); api.checked["tree"]["sha"] = "f" * 40
    assert ci.verify_reuse(api, TARGET) is None
    api = API(); api.checked["parents"] = [{"sha": HEAD}]
    assert ci.verify_reuse(api, TARGET) is None
    api = API(); api.job["conclusion"] = "skipped"
    assert ci.verify_reuse(api, TARGET) is None


@pytest.mark.parametrize("paths,expected", [(["docs/spec/studio.md", "README.md"], (False, False)),
    (["docs/exploit.py"], (True, True)), (["scripts/release.sh"], (True, True)),
    ([".github/workflows/ci.yml"], (True, True)), (["apps/studio/x.tsx"], (True, True)),
    (["tests/test_model.py"], (True, True)), (["voiceops_batch.py"], (True, False)), ([], (True, True)),
    (["pytest.ini"], (True, True)), (["conftest.py"], (True, True)), (["unknown"], (True, True))])
def test_selection_exempts_only_known_prose(paths, expected):
    assert ci.select(paths) == expected


@pytest.mark.parametrize("profile", [None, "studio"])
def test_manual_ci_runs_studio_diagnostics(monkeypatch, tmp_path, profile):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary"))
    ci.plan(None, {"inputs": {"profile": profile}} if profile else {})
    result = dict(line.split("=", 1) for line in (tmp_path / "output").read_text().splitlines())
    assert result == {
        "root": "false", "studio": "true", "mode": "studio_manual",
        "rehearsal": "false", "storage": "false",
    }


@pytest.mark.parametrize("profile", ["skip", "standard"])
def test_unsupported_manual_ci_profile_is_rejected(monkeypatch, profile):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch")
    with pytest.raises(ValueError, match="unsupported manual CI profile"):
        ci.plan(None, {"inputs": {"profile": profile}})


def configure_full_regression(monkeypatch, tmp_path):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch")
    monkeypatch.setenv("GITHUB_REPOSITORY", ci.REPOSITORY)
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    monkeypatch.setenv("GITHUB_SHA", TARGET)
    monkeypatch.setenv("FULL_REGRESSION_SHA", TARGET)
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary"))
    monkeypatch.setattr(ci, "git", lambda *args: BASE if args == ("rev-parse", "HEAD^1") else TARGET)


def test_full_regression_selects_all_suites_and_first_parent(monkeypatch, tmp_path):
    configure_full_regression(monkeypatch, tmp_path)
    ci.plan(API(), {"inputs": {"expected_sha": TARGET}})
    assert (tmp_path / "output").read_text().splitlines() == [
        "root=true", "studio=true", "mode=full_regression", "rehearsal=true", "storage=true",
        f"baseline={BASE}",
    ]


@pytest.mark.parametrize("name,value", [
    ("GITHUB_EVENT_NAME", "pull_request"),
    ("GITHUB_REPOSITORY", "other/fork"),
    ("GITHUB_REF", "refs/heads/feature"),
    ("GITHUB_SHA", HEAD),
    ("FULL_REGRESSION_SHA", ""),
    ("FULL_REGRESSION_SHA", "main"),
    ("FULL_REGRESSION_SHA", HEAD),
])
def test_full_regression_rejects_unbound_dispatch(monkeypatch, tmp_path, name, value):
    configure_full_regression(monkeypatch, tmp_path)
    monkeypatch.setenv(name, value)
    with pytest.raises(ValueError, match="exact current main SHA"):
        ci.plan(API(), {"inputs": {"expected_sha": TARGET}})
    assert not (tmp_path / "output").exists()


@pytest.mark.parametrize("inputs", [{}, {"expected_sha": ""}, {"expected_sha": HEAD}])
def test_full_regression_requires_dispatch_and_reusable_input_to_match(monkeypatch, tmp_path, inputs):
    configure_full_regression(monkeypatch, tmp_path)
    with pytest.raises(ValueError, match="exact current main SHA"):
        ci.plan(API(), {"inputs": inputs})
    assert not (tmp_path / "output").exists()


def test_full_regression_rejects_stale_main_or_mismatched_checkout(monkeypatch, tmp_path):
    configure_full_regression(monkeypatch, tmp_path)
    event = {"inputs": {"expected_sha": TARGET}}
    with pytest.raises(ValueError, match="exact current main SHA"):
        ci.plan(SimpleNamespace(request=lambda path: {"object": {"sha": HEAD}}), event)
    monkeypatch.setattr(ci, "git", lambda *args: HEAD)
    with pytest.raises(ValueError, match="exact current main SHA"):
        ci.plan(API(), event)


def test_studio_profile_input_cannot_narrow_pull_request_checks(monkeypatch, tmp_path):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary"))
    monkeypatch.setattr(ci, "git", lambda *args: "apps/studio-api/alembic/versions/0048.py")
    ci.plan(None, {"inputs": {"profile": "studio"}, "pull_request": {"base": {"sha": BASE}}})
    assert (tmp_path / "output").read_text() == "root=true\nstudio=true\nmode=full\nrehearsal=true\nstorage=false\n"


@pytest.mark.parametrize("path", [
    "scripts/rehearse_studio_postgres_major.py",
    "scripts/rehearse_studio_volume_transfer.py",
    "scripts/copy_studio_volume.sh",
])
def test_postgres_storage_rehearsal_is_bound_to_required_root_checks(monkeypatch, tmp_path, path):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary"))
    monkeypatch.setattr(ci, "git", lambda *args: path)
    ci.plan(None, {"pull_request": {"base": {"sha": BASE}}})
    assert (tmp_path / "output").read_text() == "root=true\nstudio=true\nmode=full\nrehearsal=false\nstorage=true\n"


def test_deployment_requires_exact_current_main_push_validation(monkeypatch, tmp_path):
    monkeypatch.setenv("GITHUB_REPOSITORY", ci.REPOSITORY)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_run")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    api = API(); api.run.update(head_sha=TARGET, event="push")
    ci.deploy_gate(api, {"workflow_run": {"id": 42}})
    assert (tmp_path / "output").read_text() == f"revision={TARGET}\n"
    for field, value in [("head_sha", HEAD), ("event", "pull_request"), ("event", "workflow_dispatch"),
                          ("path", ".github/workflows/full-regression.yml"), ("head_branch", "feature"),
                          ("conclusion", "failure"), ("status", "queued")]:
        bad = deepcopy(api); bad.run[field] = value
        with pytest.raises(ValueError, match="deployment denied"):
            ci.deploy_gate(bad, {"workflow_run": {"id": 42}})


def test_manual_cd_rejects_non_main_and_outdated_dispatch(monkeypatch, tmp_path):
    monkeypatch.setenv("GITHUB_REPOSITORY", ci.REPOSITORY)
    monkeypatch.setenv("GITHUB_EVENT_NAME", "workflow_dispatch")
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_REF", "refs/heads/feature")
    monkeypatch.setenv("GITHUB_SHA", TARGET)
    with pytest.raises(ValueError, match="current main"):
        ci.deploy_gate(API(), {})
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    monkeypatch.setenv("GITHUB_SHA", HEAD)
    with pytest.raises(ValueError, match="current main"):
        ci.deploy_gate(API(), {})


@pytest.mark.parametrize("repository", ["Just9120/Elevenlabs-API", "attacker/voiceops-studio"])
def test_rename_does_not_accept_legacy_or_foreign_repository_identity(monkeypatch, repository):
    monkeypatch.setenv("GITHUB_REPOSITORY", repository)
    with pytest.raises(ValueError, match="foreign repository"):
        ci.deploy_gate(API(), {})
    api = API()
    api.run["repository"]["full_name"] = repository
    assert not ci.required_run(api, api.run, HEAD, "pull_request")


def test_pagination_is_complete_or_rejected():
    api = ci.GitHub()
    calls = []
    api.request = lambda path: calls.append(path) or ([{}] * 100 if path.endswith("&page=1") else [])
    assert len(list(api.pages("commits/x/pulls"))) == 100
    assert len(calls) == 2
    api.request = lambda path: [{}] * 100
    with pytest.raises(ValueError, match="pagination"):
        list(api.pages("commits/x/pulls"))


def test_workflows_keep_required_aggregate_and_gate_before_secret_jobs():
    workflow = (ROOT / ci.WORKFLOW).read_text(encoding="utf-8")
    assert "name: ci-required" in workflow and "if: always()" in workflow
    assert 'test "$ROOT_RESULT" = success' in workflow
    assert 'test "$STUDIO_RESULT" = success' in workflow
    assert 'test "$RUN_EVENT:$MANUAL_PROFILE" = workflow_dispatch:studio' in workflow
    suite = (ROOT / ".github/workflows/studio-ci.yml").read_text(encoding="utf-8")
    assert "  workflow_call:" in suite and "  workflow_dispatch:" not in suite
    cd = (ROOT / ".github/workflows/studio-platform-cd.yml").read_text(encoding="utf-8")
    assert cd.startswith("name: Deploy\n")
    assert "workflow_run:" in cd and "workflows: [CI]" in cd and "  push:" not in cd
    assert cd.index("ci_validation.py deploy-gate") < cd.index("secrets.DEPLOY_HOST")
    assert cd.count("ref: ${{ needs.detect-components.outputs.revision }}") == 4
    assert "cancel-in-progress: false" in cd


def test_full_regression_workflow_reuses_validation_without_release_inputs():
    regression = (ROOT / ".github/workflows/full-regression.yml").read_text(encoding="utf-8")
    workflow = (ROOT / ci.WORKFLOW).read_text(encoding="utf-8")
    assert "workflow_dispatch:" in regression and "uses: ./.github/workflows/ci.yml" in regression
    assert re.search(r"^      expected_sha:\n(?:        [^\n]+\n)*?        required: true$", regression, re.M)
    assert "      sha:" not in regression
    assert "full_regression_sha: ${{ inputs.expected_sha }}" in regression and "secrets:" not in regression
    proof_step = workflow.split("- name: Record tested source identity", 1)[1]
    assert proof_step.startswith("\n        if: inputs.full_regression_sha == ''\n")


@pytest.mark.parametrize("workflow", ["studio-worker-status.yml", "studio-worker-drain.yml", "studio-processing-preflight.yml"])
def test_operations_workflow_passes_the_same_repository_identity_as_deploy_gate(workflow):
    text = (ROOT / ".github/workflows" / workflow).read_text(encoding="utf-8")
    passed_repositories = re.findall(r"\$\(shell_quote ([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)\)", text)
    assert passed_repositories == [ci.REPOSITORY]


def test_main_without_reuse_preserves_both_drills(monkeypatch, tmp_path):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "push")
    monkeypatch.setenv("GITHUB_SHA", TARGET)
    monkeypatch.setenv("GITHUB_OUTPUT", str(tmp_path / "output"))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(tmp_path / "summary"))
    monkeypatch.setattr(ci, "verify_reuse", lambda *_: None)
    monkeypatch.setattr(ci, "git", lambda *args: "deploy/studio/database-roles.sql\0scripts/copy_studio_volume.sh\0")
    ci.plan(None, {"before": BASE})
    assert (tmp_path / "output").read_text().splitlines() == [
        "root=true", "studio=true", "mode=full", "rehearsal=true", "storage=true", f"baseline={BASE}",
    ]


def test_move_to_docs_preserves_executable_scope(tmp_path, monkeypatch):
    import subprocess

    monkeypatch.chdir(tmp_path)

    def git(*args):
        return subprocess.check_output(["git", *args], text=True).strip()

    monkeypatch.setattr(ci, "git", git)
    git("init", "-q")
    Path("apps").mkdir()
    Path("apps/a.py").write_text("print(1)")
    git("add", "apps")
    base = git("write-tree")
    Path("docs").mkdir()
    git("mv", "apps/a.py", "docs/a.md")
    paths = ci.changed_paths(base, git("write-tree"))
    assert set(paths) == {"apps/a.py", "docs/a.md"}
    assert ci.select(paths) == (True, True)


def test_missing_diff_base_cannot_authorize_merge(monkeypatch):
    monkeypatch.setenv("GITHUB_EVENT_NAME", "pull_request")
    with pytest.raises(ValueError, match="validation base"):
        ci.plan(None, {"pull_request": {"base": {"sha": "0" * 40}}})
