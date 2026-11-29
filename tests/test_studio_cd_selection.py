from pathlib import Path

import pytest

from scripts import studio_cd_selection as cd


def commit(**files):
    for name, content in files.items():
        target = Path(name)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8")
    cd.git("add", ".")
    cd.git("commit", "-m", ", ".join(files))
    return cd.git("rev-parse", "HEAD")


def snapshot(web, api, worker):
    return f"web={web}\napi={api}\nworker={worker}"


@pytest.fixture
def history(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    cd.git("init", "-q")
    cd.git("config", "user.email", "test@example.invalid")
    cd.git("config", "user.name", "Studio test")
    first = commit(**{"README.md": "baseline"})
    web = commit(**{"apps/studio/src/App.tsx": "web"})
    schema = commit(**{"apps/studio-api/alembic/versions/0001.py": "migration"})
    api = commit(**{"apps/studio-api/studio_api/main.py": "api"})
    main = commit(**{"docs/update.md": "latest commit touches only documentation"})
    return first, web, schema, api, main


def automatic(history, raw, *, migrations=True):
    return cd.select("workflow_run", "", automatic=True, migrations=migrations,
                     candidate=history[-1], runtime_snapshot=raw)


def test_intervening_changes_survive_a_docs_only_tip(history):
    first, _, _, _, _ = history
    result = automatic(history, snapshot(first, first, first))
    assert result["web"] is True
    assert result["api"] is False
    assert result["migration_release"] is True
    assert result["migration_reason"] == "source_changed_approval_required"
    assert result["worker"] is False
    assert result["worker_reason"] == "manual_only_dependency_changed"


def test_compares_each_component_to_its_separate_base(history):
    first, web, schema, api, _ = history
    result = automatic(history, snapshot(web, schema, first))
    assert result["web"] is False
    assert result["api"] is True
    assert result["api_base"] == schema
    assert result["migration_release"] is False
    assert result["worker_reason"] == "manual_only_dependency_changed"
    settled = automatic(history, snapshot(web, api, api))
    assert not any(settled[k] for k in ("web", "api", "migration_release", "worker"))


def test_disabled_migration_does_not_escape_to_ordinary_api(history):
    first, web, _, api, _ = history
    result = automatic(history, snapshot(web, first, api), migrations=False)
    assert result["api"] is False
    assert result["migration_release"] is False
    assert result["api_reason"] == "manual_migration_required"
    assert result["migration_reason"] == "automatic_migration_release_disabled"
    manual = cd.select("workflow_dispatch", "migration", automatic=True, migrations=False,
                       candidate=history[-1], runtime_snapshot="")
    assert manual["migration_release"] is False
    assert manual["migration_reason"] == "manual_migration_release_disabled"


@pytest.mark.parametrize("component", ["web", "api"])
def test_unavailable_or_nonancestor_automatic_base_stops_selection(history, component):
    first, _, _, _, main = history
    cd.git("checkout", "--detach", first)
    unrelated = commit(**{"docs/parallel.md": "not in candidate history"})
    cd.git("checkout", "--detach", main)
    for invalid, reason in (
        ("unavailable", "running revision unavailable"),
        ("a" * 40, "not on candidate history"),
        (unrelated, "not on candidate history"),
    ):
        bases = dict(web=first, api=first, worker=first)
        bases[component] = invalid
        with pytest.raises(ValueError, match=f"{component}: .*{reason}"):
            automatic(history, snapshot(**bases))


def test_drained_worker_stays_manual_and_other_lanes_are_independent(history):
    _, web, schema, _, _ = history
    result = automatic(history, snapshot(web, schema, "unavailable"))
    assert result["api"] is True
    assert result["worker"] is False
    assert result["worker_reason"] == "manual_only_runtime_unverified"


def test_runtime_snapshot_requires_exact_records():
    valid = snapshot("a" * 40, "b" * 40, "unavailable")
    for invalid in (valid + "\napi=" + "a" * 40,
                    valid + "\nartifact=unavailable",
                    valid.replace("api=", "api=--"),
                    "web=" + "a" * 40):
        with pytest.raises(ValueError, match="runtime revision snapshot"):
            cd.parse_revisions(invalid)


def test_manual_and_disabled_routes_do_not_need_runtime_readback(history):
    *_, main = history
    for component, key in (("web", "web"), ("api", "api"), ("worker", "worker"),
                           ("migration", "migration_release")):
        result = cd.select("workflow_dispatch", component, automatic=False, migrations=True,
                           candidate=main, runtime_snapshot="")
        assert result[key] is True
        assert result["web_base"] == "not_read"
        if component == "migration":
            assert result["migration_reason"] == "manual_selection_approval_required"
    disabled = cd.select("workflow_run", "", automatic=False, migrations=True,
                         candidate=main, runtime_snapshot="")
    assert disabled["api_reason"] == "automatic_cd_disabled"


def test_candidate_must_match_trusted_checkout_even_for_manual_releases(history):
    first, *_ = history
    with pytest.raises(ValueError, match="trusted deployment candidate"):
        cd.select("workflow_dispatch", "api", automatic=False, migrations=False,
                  candidate=first, runtime_snapshot="")


def test_selector_writes_noop_reasons_without_waiting_for_another_job(history, tmp_path):
    first, web, _, api, _ = history
    decision = automatic(history, snapshot(web, api, first))
    path = tmp_path / "summary.md"
    cd.write_selection_summary(path, decision)
    summary = path.read_text(encoding="utf-8")
    assert f"| Web | no | not_changed | {web} |" in summary
    assert f"| API | no | not_changed | {api} |" in summary
    assert f"| Protected migration | no | not_changed | {api} |" in summary
    assert f"| Worker | no | manual_only_dependency_changed | {first} |" in summary
