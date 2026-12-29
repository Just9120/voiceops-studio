from __future__ import annotations

import json
from contextlib import contextmanager, ExitStack
from datetime import datetime

from .stage_timings import stage_interval
from .elevenlabs_transcription import ElevenLabsTranscriptionError
from .job_elevenlabs_transcription import (
    JobElevenLabsTranscriptionError,
    JobElevenLabsTranscriptionReason,
    transcribe_processing_job_source_with_elevenlabs,
)
from .media_preparation import prepare_yandex_media_file
from .models import ProviderCredential, TranscriptionJob
from .security import utcnow
from .stt_provider import SttCapabilityError, resolve_capability
from .stt_provider_health import provider_health, record_provider_failure, record_provider_success
from .yandex_transcription import YandexTranscriptionTransport
from .transcription_metadata import stored_model
from .provider_usage_accounting import ProviderUsageAccountingError, resolve_pricing_snapshot
from .work_progress import measured_work


def _credential_config(credential: ProviderCredential | None) -> dict:
    try:
        payload = json.loads(credential.config_json or "{}") if credential else {}
    except (TypeError, ValueError):
        payload = {}
    return payload if isinstance(payload, dict) else {}


def _yandex_usage_available(job, settings):
    try:
        resolve_pricing_snapshot(job, settings)
        return True
    except ProviderUsageAccountingError as exc:
        if exc.reason.value == "provider_pricing_unavailable":
            return False  # Missing optional tariff is explicit unavailable, never free or a new STT blocker.
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.provider_pricing_unavailable) from exc


@contextmanager
def transcribe_processing_job_source(
    db,
    *,
    job_id: str,
    job_source_id: str,
    lease_owner_id: str,
    lease_generation: int,
    settings,
    now: datetime | None = None,
    clock=None,
    **kwargs,
):
    clock = clock or (lambda: utcnow().replace(tzinfo=None))
    job = db.get(TranscriptionJob, job_id)
    if job is None:
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.prerequisites_unavailable)
    provider = (job.provider or "elevenlabs").strip().lower()
    if provider in {"yandex", "gemini", "nemotron"}:
        from .job_cached_transcript import completed_yandex_result, restore_cached_yandex_transcript
        if completed_yandex_result(db, job, job_source_id) is not None:
            with ExitStack() as stack:
                with stage_interval("assembly", status="reused"):
                    restored = stack.enter_context(restore_cached_yandex_transcript(db, job_id=job_id, job_source_id=job_source_id,
                    lease_owner_id=lease_owner_id, lease_generation=lease_generation, settings=settings,
                    now=clock()))
                yield restored
            return
    if provider in {"elevenlabs", "mistral", "tbank"}:
        from .job_cached_transcript import fully_cached_relation, restore_cached_transcript
        if fully_cached_relation(db, job, job_source_id, clock()):
            with ExitStack() as stack:
                with stage_interval("assembly", status="reused"):
                    restored = stack.enter_context(restore_cached_transcript(db, job_id=job_id, job_source_id=job_source_id,
                    lease_owner_id=lease_owner_id, lease_generation=lease_generation, settings=settings, now=clock()))
                yield restored
            return
    if provider == "nemotron":
        # A lost/expired checkpoint cannot turn local selection into paid STT.
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.prerequisites_unavailable)
    mode = (job.operating_mode or "standard").strip().lower()
    try:
        capability = resolve_capability(settings, provider, mode)
    except SttCapabilityError as exc:
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.provider_mismatch) from exc
    model = stored_model(job.options_json) or capability.model
    health = provider_health(db, provider=provider, operating_mode=mode, now=clock())
    if not health.available:
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.provider_unavailable)
    db.rollback()

    opener_kwargs = dict(
        db=db,
        job_id=job_id,
        job_source_id=job_source_id,
        lease_owner_id=lease_owner_id,
        lease_generation=lease_generation,
        settings=settings,
        now=now,
        clock=clock,
        expected_provider=provider,
        provider_model=model,
        **kwargs,
    )
    if provider == "elevenlabs":
        opener_kwargs.update(usage_accounting_enabled=True, part_checkpoints_enabled=True)
    elif provider == "yandex":
        credential = db.get(ProviderCredential, job.provider_credential_id) if job.provider_credential_id else None
        folder_id = str(_credential_config(credential).get("folder_id") or "").strip()
        if not folder_id or len(folder_id) > 256:
            raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.prerequisites_unavailable)
        db.rollback()
        opener_kwargs.update(
            media_preparer=prepare_yandex_media_file,
            elevenlabs_transport=YandexTranscriptionTransport(
                db=db,
                job_id=job_id,
                job_source_id=job_source_id,
                settings=settings,
                folder_id=folder_id,
                clock=clock,
            ),
            usage_accounting_enabled=_yandex_usage_available(job, settings),
            part_checkpoints_enabled=False,
        )
    elif provider in {"mistral", "gemini", "tbank"}:
        from .provider_media import whole_file_preparer
        from .transcription_options import job_diarization_enabled
        from .job_source_materialization import processing_source_control
        diarize = job_diarization_enabled(job.options_json)
        check = processing_source_control(db, job_id=job_id, job_source_id=job_source_id,
            lease_owner_id=lease_owner_id, lease_generation=lease_generation, clock=clock, settings=settings)
        if provider == "mistral":
            from .mistral_transcription import MistralTranscriptionTransport
            transport = MistralTranscriptionTransport(check=check)
        elif provider == "tbank":
            from .tbank_transcription import TbankTranscriptionTransport
            transport = TbankTranscriptionTransport(check=check)
        else:
            from .gemini_transcription import GeminiTranscriptionTransport
            transport = GeminiTranscriptionTransport(db=db, job_id=job_id, job_source_id=job_source_id,
                settings=settings, clock=clock, check=check)
        opener_kwargs.update(media_preparer=whole_file_preparer(provider, diarize=diarize),
            elevenlabs_transport=transport, usage_accounting_enabled=False, part_checkpoints_enabled=True)
    else:
        raise JobElevenLabsTranscriptionError(JobElevenLabsTranscriptionReason.provider_mismatch)

    try:
        with measured_work(db, job=job, owner=lease_owner_id, generation=lease_generation, clock=clock), transcribe_processing_job_source_with_elevenlabs(**opener_kwargs) as result:
            try:
                record_provider_success(db, provider=provider, operating_mode=mode, now=clock())
                db.commit()
            except Exception:
                db.rollback()
            yield result
    except (JobElevenLabsTranscriptionError, ElevenLabsTranscriptionError) as exc:
        failure_code = getattr(getattr(exc, "reason", None), "value", "provider_unavailable")
        try:
            db.rollback()
            record_provider_failure(
                db,
                provider=provider,
                operating_mode=mode,
                failure_code=failure_code,
                threshold=settings.stt_health_failure_threshold,
                cooldown_seconds=settings.stt_health_cooldown_seconds,
                now=clock(),
            )
            db.commit()
        except Exception:
            db.rollback()
        raise
