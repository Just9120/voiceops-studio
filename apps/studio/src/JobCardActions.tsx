import type { TranscriptionJob } from "./jobModel";

export function JobCardActions({
  job,
  onOpen,
  onCancel,
  cancelPending = false,
  canAbandonRecovery = false,
}: {
  job: TranscriptionJob;
  onOpen: (jobId: string) => void | Promise<void>;
  onCancel: (jobId: string) => void | Promise<void>;
  cancelPending?: boolean;
  canAbandonRecovery?: boolean;
}) {
  return (
    <div className="job-actions">
      <button type="button" onClick={() => void onOpen(job.id)}>
        Открыть
      </button>
      {(job.status === "queued" || (job.status === "processing" && !job.cancel_requested_at) ||
        (job.status === "failed" && canAbandonRecovery)) && (
        <button
          type="button"
          disabled={cancelPending}
          aria-busy={cancelPending}
          onClick={() => void onCancel(job.id)}
        >
          {job.status === "failed" ? "Отказаться от восстановления" :
            job.status === "processing" ? "Запросить отмену" : "Отменить"}
        </button>
      )}
      {job.status === "processing" && job.cancel_requested_at && (
        <span>Отмена запрошена</span>
      )}
    </div>
  );
}
