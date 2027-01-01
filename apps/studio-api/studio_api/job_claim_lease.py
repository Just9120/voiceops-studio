from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from .job_claim_readiness import build_claim_readiness
from .models import (JobSourceStatus, JobStatus, Source, SourceType, SourceUploadStatus,
                     TranscriptionJob, TranscriptionJobOutput, TranscriptionJobSource,
                     TranscriptionJobSourceAttempt, TranscriptionOutputReconciliation, YandexDiskResource)

MAX_LEASE_OWNER_ID_LENGTH = 128
MAX_LEASE_TTL = timedelta(hours=24)


class JobLeaseFailureReason(str, Enum):
    invalid_owner = "invalid_owner"
    invalid_ttl = "invalid_ttl"
    job_not_found = "job_not_found"
    job_not_queued = "job_not_queued"
    job_not_ready = "job_not_ready"
    lease_active = "lease_active"
    lease_not_owned = "lease_not_owned"
    lease_not_active = "lease_not_active"
    lease_not_releasable = "lease_not_releasable"


class JobLeaseError(RuntimeError):
    def __init__(self, reason: JobLeaseFailureReason):
        self.reason = reason
        super().__init__(reason.value)


@dataclass(frozen=True)
class JobLeaseHandle:
    job_id: str
    lease_owner_id: str
    lease_generation: int
    claimed_at: datetime
    lease_expires_at: datetime


def is_lease_active(job: TranscriptionJob, now: datetime) -> bool:
    if not job.lease_owner_id or not job.lease_expires_at:
        return False
    return _as_utc_aware(job.lease_expires_at) > _as_utc_aware(now)


def _as_utc_aware(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def acquire_next_ready_job_lease(
    db: Session,
    *,
    lease_owner_id: str,
    now: datetime,
    lease_ttl: timedelta,
    additional_filters=(),
    should_stop=lambda: False,
) -> JobLeaseHandle | None:
    owner = _validated_owner(lease_owner_id)
    now = _as_utc_aware(now)
    expires_at = now + _validated_ttl(lease_ttl)
    excluded_job_ids: set[str] = set()
    while not should_stop():
        filters = [
            *additional_filters,
            TranscriptionJob.status == JobStatus.queued,
            # The PC performs local inference. VPS can only export its accepted
            # encrypted result; it must never seize a pending local execution.
            or_(TranscriptionJob.provider.is_(None), TranscriptionJob.provider != "nemotron",
                TranscriptionJob.local_result_ready_at.is_not(None)),
            or_(
                TranscriptionJob.retry_not_before_at.is_(None),
                TranscriptionJob.retry_not_before_at <= now,
            ),
            or_(
                TranscriptionJob.lease_owner_id.is_(None),
                TranscriptionJob.lease_expires_at.is_(None),
                TranscriptionJob.lease_expires_at <= now,
            ),
        ]
        if excluded_job_ids:
            filters.append(TranscriptionJob.id.not_in(excluded_job_ids))

        job = db.execute(
            select(TranscriptionJob)
            .where(*filters)
            .order_by(TranscriptionJob.created_at.asc(), TranscriptionJob.id.asc())
            .limit(1)
            .with_for_update(skip_locked=True)
        ).scalar_one_or_none()
        if job is None:
            return None
        if job.status != JobStatus.queued or is_lease_active(job, now):
            excluded_job_ids.add(job.id)
            continue
        if not build_claim_readiness(job, now=now)["ready_for_future_claim"]:
            excluded_job_ids.add(job.id)
            continue
        if should_stop():
            return None
        return _apply_job_lease(db, job=job, owner=owner, claimed_at=now, expires_at=expires_at)
    return None


def parallel_source_identity(db, source, owner_user_id):
    """Return a verified metadata identity suitable for comparing lookahead inputs."""
    if source is None:
        return None
    if source.source_type == SourceType.local_upload and source.s3_bucket and source.s3_object_key:
        return SourceType.local_upload, source.s3_bucket, source.s3_object_key
    if source.source_type == SourceType.google_drive and source.drive_file_id and any((
        source.drive_revision_id, source.drive_md5_checksum, source.drive_sha256_checksum,
    )):
        return SourceType.google_drive, source.drive_file_id, None
    if source.source_type == SourceType.yandex_disk and source.drive_file_id:
        resource = db.get(YandexDiskResource, source.drive_file_id)
        if resource and resource.owner_user_id == owner_user_id and not resource.is_folder and resource.version_fingerprint:
            return SourceType.yandex_disk, resource.account_uid, resource.path
    return None


def source_has_provider_or_output_history(relation_id):
    attempts = TranscriptionJobSourceAttempt
    sent = select(attempts.id).where(
        attempts.job_source_id == relation_id,
        or_(attempts.provider_request_started_at.is_not(None), attempts.provider_response_returned_at.is_not(None),
            attempts.provider_total_parts.is_not(None), attempts.provider_media_plan_json.is_not(None),
            attempts.provider_pending_part_index.is_not(None), attempts.provider_pending_duration_ms.is_not(None),
            attempts.provider_completed_parts > 0,
            attempts.provider_billed_duration_ms > 0, attempts.provider_cost_amount > 0,
            attempts.provider_accounting_status.is_distinct_from("not_started")),
    ).exists()
    outputs = [select(model.id).where(model.job_source_id == relation_id).exists()
               for model in (TranscriptionJobOutput, TranscriptionOutputReconciliation)]
    return or_(sent, *outputs)


def independent_job_filters(*, job_id, source_id, source_identity, owner_user_id, now, maximum_size):
    # An explicitly confirmed long recording may have run admission already.
    # It may look ahead only while the selected source has no provider/output history.
    only_source = select(func.count(TranscriptionJobSource.id)).where(
        TranscriptionJobSource.job_id == TranscriptionJob.id,
    ).scalar_subquery()
    local = and_(Source.source_type == SourceType.local_upload, Source.s3_bucket != "", Source.s3_object_key != "")
    drive = and_(Source.source_type == SourceType.google_drive, Source.drive_file_id != "",
                 or_(Source.drive_revision_id != "", Source.drive_md5_checksum != "", Source.drive_sha256_checksum != ""))
    disk = select(YandexDiskResource.id).where(
        YandexDiskResource.id == Source.drive_file_id,
        YandexDiskResource.owner_user_id == owner_user_id,
        YandexDiskResource.is_folder.is_(False),
        YandexDiskResource.version_fingerprint != "",
    )
    primary_type, primary_key, primary_path = source_identity
    if primary_type == SourceType.local_upload:
        local = and_(local, or_(Source.s3_bucket != primary_key, Source.s3_object_key != primary_path))
    elif primary_type == SourceType.google_drive:
        drive = and_(drive, Source.drive_file_id != primary_key)
    elif primary_type == SourceType.yandex_disk:
        disk = disk.where(or_(YandexDiskResource.account_uid != primary_key, YandexDiskResource.path != primary_path))
    eligible_source = select(TranscriptionJobSource.id).join(Source).where(
        TranscriptionJobSource.job_id == TranscriptionJob.id,
        TranscriptionJobSource.status == JobSourceStatus.queued,
        Source.project_id == TranscriptionJob.project_id,
        Source.id != source_id,
        ~source_has_provider_or_output_history(TranscriptionJobSource.id),
        or_(local, drive, and_(Source.source_type == SourceType.yandex_disk, disk.exists())),
        Source.upload_status == SourceUploadStatus.uploaded,
        Source.deleted_at.is_(None),
        or_(Source.expires_at.is_(None), Source.expires_at > _as_utc_aware(now)),
        Source.size_bytes.between(1, maximum_size),
    ).exists()
    return (
        TranscriptionJob.id != job_id,
        TranscriptionJob.owner_user_id == owner_user_id,
        TranscriptionJob.provider == "elevenlabs",
        or_(and_(TranscriptionJob.attempt_count == 0, TranscriptionJob.lease_generation == 0),
            TranscriptionJob.long_duration_cost_confirmed.is_(True)),
        TranscriptionJob.cancel_requested_at.is_(None),
        only_source == 1,
        eligible_source,
    )


def acquire_job_lease(
    db: Session,
    *,
    job_id: str,
    lease_owner_id: str,
    now: datetime,
    lease_ttl: timedelta,
    local_device_id: str | None = None,
) -> JobLeaseHandle:
    owner = _validated_owner(lease_owner_id)
    now = _as_utc_aware(now)
    expires_at = now + _validated_ttl(lease_ttl)
    job = _locked_job(db, job_id)
    if job is None:
        raise JobLeaseError(JobLeaseFailureReason.job_not_found)
    if job.status != JobStatus.queued:
        raise JobLeaseError(JobLeaseFailureReason.job_not_queued)
    if job.provider == "nemotron" and job.local_result_ready_at is None:
        if local_device_id is None or job.local_device_id != local_device_id or owner != "local:" + local_device_id:
            raise JobLeaseError(JobLeaseFailureReason.job_not_ready)
    elif local_device_id is not None:
        raise JobLeaseError(JobLeaseFailureReason.job_not_ready)
    if job.retry_not_before_at is not None and _as_utc_aware(job.retry_not_before_at) > now:
        raise JobLeaseError(JobLeaseFailureReason.job_not_ready)
    if not build_claim_readiness(job, now=now)["ready_for_future_claim"]:
        raise JobLeaseError(JobLeaseFailureReason.job_not_ready)
    if is_lease_active(job, now):
        raise JobLeaseError(JobLeaseFailureReason.lease_active)

    return _apply_job_lease(db, job=job, owner=owner, claimed_at=now, expires_at=expires_at)


def renew_job_lease(
    db: Session,
    *,
    job_id: str,
    lease_owner_id: str,
    lease_generation: int,
    now: datetime,
    lease_ttl: timedelta,
) -> JobLeaseHandle:
    owner = _validated_owner(lease_owner_id)
    now = _as_utc_aware(now)
    expires_at = now + _validated_ttl(lease_ttl)
    job = _locked_job(db, job_id)
    if job is None:
        raise JobLeaseError(JobLeaseFailureReason.job_not_found)
    if job.status not in {JobStatus.queued, JobStatus.processing}:
        raise JobLeaseError(JobLeaseFailureReason.job_not_queued)
    _require_current_owner(job, owner, lease_generation)
    if not is_lease_active(job, now):
        raise JobLeaseError(JobLeaseFailureReason.lease_not_active)

    job.lease_expires_at = expires_at
    db.flush()
    return _handle(job)


def release_job_lease(
    db: Session, *, job_id: str, lease_owner_id: str, lease_generation: int) -> bool:
    owner = _validated_owner(lease_owner_id)
    job = _locked_job(db, job_id)
    if job is None:
        raise JobLeaseError(JobLeaseFailureReason.job_not_found)
    _require_current_owner(job, owner, lease_generation)
    if job.status == JobStatus.processing:
        raise JobLeaseError(JobLeaseFailureReason.lease_not_releasable)
    if job.lease_expires_at is None:
        raise JobLeaseError(JobLeaseFailureReason.lease_not_active)
    job.lease_owner_id = None
    job.lease_expires_at = None
    db.flush()
    return True


def invalidate_job_lease(job: TranscriptionJob) -> None:
    job.lease_owner_id = None
    job.lease_expires_at = None


def _apply_job_lease(
    db: Session,
    *,
    job: TranscriptionJob,
    owner: str,
    claimed_at: datetime,
    expires_at: datetime,
) -> JobLeaseHandle:
    job.lease_generation = (job.lease_generation or 0) + 1
    job.lease_owner_id = owner
    job.claimed_at = claimed_at
    job.lease_expires_at = expires_at
    db.flush()
    return _handle(job)


def _locked_job(db: Session, job_id: str) -> TranscriptionJob | None:
    return db.execute(select(TranscriptionJob).where(TranscriptionJob.id == job_id).with_for_update()).scalar_one_or_none()


def _validated_owner(value: str) -> str:
    owner = value.strip() if isinstance(value, str) else ""
    if not owner or len(owner) > MAX_LEASE_OWNER_ID_LENGTH:
        raise JobLeaseError(JobLeaseFailureReason.invalid_owner)
    return owner


def _validated_ttl(value: timedelta) -> timedelta:
    if value <= timedelta(0) or value > MAX_LEASE_TTL:
        raise JobLeaseError(JobLeaseFailureReason.invalid_ttl)
    return value


def _require_current_owner(job: TranscriptionJob, owner: str, generation: int) -> None:
    if job.lease_owner_id != owner or job.lease_generation != generation:
        raise JobLeaseError(JobLeaseFailureReason.lease_not_owned)


def _handle(job: TranscriptionJob) -> JobLeaseHandle:
    if not job.lease_owner_id or not job.claimed_at or not job.lease_expires_at:
        raise JobLeaseError(JobLeaseFailureReason.lease_not_active)
    return JobLeaseHandle(
        job_id=job.id,
        lease_owner_id=job.lease_owner_id,
        lease_generation=job.lease_generation,
        claimed_at=job.claimed_at,
        lease_expires_at=job.lease_expires_at,
    )
