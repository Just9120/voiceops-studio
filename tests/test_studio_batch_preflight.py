from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest


def test_preflight_duration_uses_selected_prepared_version_not_original():
    from studio_api.media_context import known_prepared_duration_seconds
    source = SimpleNamespace(prepared_audio_context_json=json.dumps({
        "job_id": "00000000-0000-0000-0000-000000000001",
        "input_duration_ms": 15000, "output_duration_ms": 13226,
        "pauses_removed": True,
    }))
    assert known_prepared_duration_seconds(source) == 13.226
    assert known_prepared_duration_seconds(SimpleNamespace()) is None
    source.prepared_audio_context_json = "malformed"
    assert known_prepared_duration_seconds(source) is None


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "apps/studio-api"))


def test_batch_preflight_payload_is_ordered_explicit_and_browser_safe():
    from studio_api.batch_preflight import build_batch_preflight_payload
    from studio_api.transcript_catalog import (
        ExistingResultMatch,
        ExistingResultMatchStatus,
        ProviderAttemptAuthorityStatus,
    )

    sources = [
        SimpleNamespace(
            id="private-source-a",
            source_type=SimpleNamespace(value="google_drive"),
            original_filename=" Interview.mp4 ",
            mime_type="video/mp4",
            size_bytes=2048,
            drive_file_id="private-drive-id",
            drive_file_url="https://drive.google.com/private-source",
            s3_bucket="private-bucket",
            s3_object_key="private/object/key",
        ),
        SimpleNamespace(
            id="private-source-b",
            source_type=SimpleNamespace(value="local_upload"),
            original_filename="Local.ogg",
            mime_type=None,
            size_bytes=None,
            s3_object_key="private/local/key",
        ),
    ]
    folders = [
        SimpleNamespace(
            id="private-folder-a",
            name="Results A",
            web_view_url="https://drive.google.com/private-folder-a",
        ),
        SimpleNamespace(id="private-folder-b", name=None, web_view_url=None),
    ]

    payload = build_batch_preflight_payload(
        sources=sources,
        output_folders=folders,
        titles=["First", None],
        language_mode="detect",
        diarization_enabled=True,
        existing_result_matches={
            "private-source-a": ExistingResultMatch(
                status=ExistingResultMatchStatus.accepted_match,
                accepted_output_count=1,
                matching_settings_count=1,
            ),
            "private-source-b": ExistingResultMatch(
                status=ExistingResultMatchStatus.standardization_required,
                accepted_output_count=2,
                matching_settings_count=2,
            ),
        },
        reprocess_existing=[False, True],
        provider_attempt_authorities={
            "private-source-a": ProviderAttemptAuthorityStatus.in_flight,
            "private-source-b": ProviderAttemptAuthorityStatus.available,
        },
    )

    assert set(payload) == {
        "provider",
        "model",
        "operating_mode",
        "language_mode",
        "diarization_enabled",
        "dictionary_term_count",
        "existing_result_authority",
        "items",
        "summary",
        "confirmation_required",
    }
    assert payload["operating_mode"] == "standard"
    assert payload["dictionary_term_count"] == 0
    assert payload["provider"] == "elevenlabs"
    assert payload["model"] == "scribe_v2"
    assert payload["summary"] == {
        "process_count": 1,
        "skip_count": 0,
        "blocked_count": 1,
    }
    assert payload["existing_result_authority"] == {
        "status": "partial",
        "reason_code": "unlinked_catalog_entries_excluded",
    }
    assert [item["position"] for item in payload["items"]] == [0, 1]
    assert payload["items"][0] == {
        "position": 0,
        "title": "First",
        "media_clip": None,
        "source": {
            "name": "Interview.mp4",
            "source_type": "google_drive",
            "mime_type": "video/mp4",
            "size_bytes": 2048,
            "duration_seconds": None,
        },
        "output_destination": {"name": "Results A"},
        "existing_result_match": {
            "status": "accepted_match",
            "accepted_output_count": 1,
            "resolution": "required",
        },
        "provider_attempt_authority": {
            "status": "blocked",
            "reason_code": "equivalent_provider_work_in_flight",
        },
        "planned_outcome": "blocked",
    }
    assert payload["items"][1]["output_destination"] == {
        "name": "Папка Google Drive"
    }
    assert payload["items"][1]["existing_result_match"] == {
        "status": "standardization_required",
        "accepted_output_count": 2,
        "resolution": "reprocess",
    }
    assert payload["items"][1]["provider_attempt_authority"] == {
        "status": "available",
        "reason_code": None,
    }
    assert payload["items"][1]["planned_outcome"] == "process"
    encoded = json.dumps(payload)
    for private_value in (
        "private-drive-id",
        "private-source",
        "private-bucket",
        "private/object/key",
        "private/local/key",
        "private-folder-a",
        "private-folder-b",
        "private-source-a",
        "private-source-b",
    ):
        assert private_value not in encoded


def test_batch_preflight_payload_rejects_misaligned_validated_inputs():
    from studio_api.batch_preflight import build_batch_preflight_payload

    with pytest.raises(ValueError, match="equal lengths"):
        build_batch_preflight_payload(
            sources=[SimpleNamespace()],
            output_folders=[],
            titles=[None],
            language_mode="ru",
            diarization_enabled=False,
            existing_result_matches={},
            reprocess_existing=[False],
            provider_attempt_authorities={},
        )


def test_batch_preflight_payload_fails_closed_without_catalog_decision():
    from studio_api.batch_preflight import build_batch_preflight_payload

    with pytest.raises(ValueError, match="catalog decision"):
        build_batch_preflight_payload(
            sources=[SimpleNamespace(id="private-source")],
            output_folders=[SimpleNamespace(name="Safe folder")],
            titles=[None],
            language_mode="ru",
            diarization_enabled=False,
            existing_result_matches={},
            reprocess_existing=[False],
            provider_attempt_authorities={},
        )


def test_batch_preflight_reprocess_does_not_override_provider_uncertainty():
    from studio_api.batch_preflight import build_batch_preflight_payload
    from studio_api.transcript_catalog import (
        ExistingResultMatch,
        ExistingResultMatchStatus,
        ProviderAttemptAuthorityStatus,
    )

    payload = build_batch_preflight_payload(
        sources=[
            SimpleNamespace(
                id="private-source",
                source_type=SimpleNamespace(value="local_upload"),
                original_filename="Safe source.wav",
            )
        ],
        output_folders=[SimpleNamespace(name="Safe folder")],
        titles=[None],
        language_mode="ru",
        diarization_enabled=False,
        existing_result_matches={
            "private-source": ExistingResultMatch(
                status=ExistingResultMatchStatus.accepted_match,
                accepted_output_count=1,
                matching_settings_count=1,
            )
        },
        reprocess_existing=[True],
        provider_attempt_authorities={
            "private-source": ProviderAttemptAuthorityStatus.unresolved
        },
        attention_job_ids={
            "private-source": "11111111-1111-4111-8111-111111111111"
        },
        include_attention_job_id=True,
    )

    assert payload["items"][0]["existing_result_match"]["resolution"] == "reprocess"
    assert payload["items"][0]["provider_attempt_authority"] == {
        "status": "blocked",
        "reason_code": "equivalent_provider_outcome_unresolved",
        "attention_job_id": None,
    }
    assert payload["items"][0]["planned_outcome"] == "blocked"
    assert payload["summary"] == {
        "process_count": 0,
        "skip_count": 0,
        "blocked_count": 1,
    }


def test_batch_preflight_recovery_id_is_opt_in_for_new_browser_clients():
    from studio_api.batch_preflight import build_batch_preflight_payload
    from studio_api.transcript_catalog import (
        ExistingResultMatch,
        ExistingResultMatchStatus,
        ProviderAttemptAuthorityStatus,
    )

    source = SimpleNamespace(
        id="private-source",
        source_type=SimpleNamespace(value="google_drive"),
        original_filename="Lecture.flac",
    )
    kwargs = dict(
        sources=[source],
        output_folders=[SimpleNamespace(name="Results")],
        titles=[None],
        language_mode="ru",
        diarization_enabled=False,
        existing_result_matches={
            source.id: ExistingResultMatch(
                status=ExistingResultMatchStatus.no_match,
                accepted_output_count=0,
                matching_settings_count=0,
            )
        },
        reprocess_existing=[False],
        provider_attempt_authorities={
            source.id: ProviderAttemptAuthorityStatus.unresolved,
        },
        attention_job_ids={source.id: "11111111-1111-4111-8111-111111111111"},
    )
    legacy = build_batch_preflight_payload(**kwargs)
    recovery = build_batch_preflight_payload(**kwargs, include_attention_job_id=True)
    assert legacy["items"][0]["provider_attempt_authority"] == {
        "status": "blocked", "reason_code": "equivalent_provider_outcome_unresolved",
    }
    assert recovery["items"][0]["provider_attempt_authority"] == {
        "status": "blocked",
        "reason_code": "equivalent_provider_outcome_unresolved",
        "attention_job_id": "11111111-1111-4111-8111-111111111111",
    }


def test_batch_preflight_fails_closed_without_provider_attempt_authority():
    from studio_api.batch_preflight import build_batch_preflight_payload
    from studio_api.transcript_catalog import (
        ExistingResultMatch,
        ExistingResultMatchStatus,
    )

    with pytest.raises(ValueError, match="provider-attempt authority"):
        build_batch_preflight_payload(
            sources=[SimpleNamespace(id="private-source")],
            output_folders=[SimpleNamespace(name="Safe folder")],
            titles=[None],
            language_mode="ru",
            diarization_enabled=False,
            existing_result_matches={
                "private-source": ExistingResultMatch(
                    status=ExistingResultMatchStatus.no_match,
                    accepted_output_count=0,
                    matching_settings_count=0,
                )
            },
            reprocess_existing=[False],
            provider_attempt_authorities={},
        )


def test_preflight_quote_is_opt_in_and_uses_confirmed_duration_and_public_tariff():
    from datetime import date

    from studio_api.batch_preflight import build_batch_preflight_payload
    from studio_api.transcript_catalog import ExistingResultMatch, ExistingResultMatchStatus, ProviderAttemptAuthorityStatus

    source = SimpleNamespace(id="source", prepared_audio_context_json=json.dumps({
        "job_id": "00000000-0000-0000-0000-000000000001", "input_duration_ms": 1800000,
        "output_duration_ms": 900000, "pauses_removed": True,
    }))
    settings = SimpleNamespace(elevenlabs_scribe_v2_rate_per_hour_usd="0.44",
        elevenlabs_pricing_effective_date=date(2026, 1, 1),
        elevenlabs_pricing_source="elevenlabs_public_api_pricing")
    inputs = dict(sources=[source], output_folders=[SimpleNamespace(name="Folder")], titles=[None],
        language_mode="ru", diarization_enabled=False, reprocess_existing=[False],
        existing_result_matches={"source": ExistingResultMatch(
            status=ExistingResultMatchStatus.no_match, accepted_output_count=0, matching_settings_count=0)},
        provider_attempt_authorities={"source": ProviderAttemptAuthorityStatus.available})

    assert "cost_estimate" not in build_batch_preflight_payload(**inputs)
    assert "cost_estimate" not in build_batch_preflight_payload(**inputs, pricing_settings=SimpleNamespace())
    assert build_batch_preflight_payload(**inputs, pricing_settings=settings)["cost_estimate"] == {
        "amount": "0.11000000", "currency": "USD",
    }
    source.prepared_audio_context_json = None
    assert "cost_estimate" not in build_batch_preflight_payload(**inputs, pricing_settings=settings)
