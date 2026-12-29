import { JobStageHistory } from "./JobStageHistory";
import { ServerCopy } from "./ServerCopy";
import { formatMediaTimestamp } from "./formatters";
import { transcriptionLanguageModeLabel } from "./jobModel";
import { useEffect, useRef, useState } from "react";

import { JobCardActions } from "./JobCardActions";
import { JobCardSummary } from "./JobCardSummary";
import { JobDetailSection } from "./JobDetailSection";
import { JobOutputsSection } from "./JobOutputsSection";
import type {
  JobDetailState,
  JobOutputsState,
  TranscriptionJob,
} from "./jobModel";
import { cancellableRecovery, jobTitle, isApprovedOutputUrl } from "./jobModel";
import { ActionMenu } from "./ActionMenu";
import { ResourceExternalLink } from "./resourceLinks";
import type {
  JobAttentionCandidate,
  JobRetryState,
  OutputReconciliationState,
} from "./jobRecoveryModel";
import { OutputReconciliationNotice } from "./OutputReconciliationNotice";
import { JobProgressPipeline } from "./JobProgressPipeline";
import type { JobProgressState } from "./jobProgressModel";
import { SpeakerIdentityPanel } from "./SpeakerIdentityPanel";
import { DetailDrawer } from "./DetailDrawer";

export function JobCard({
  job,
  detail,
  outputs,
  reconciliation,
  retry,
  progress,
  onOpen,
  onCancel,
  cancelPending = false,
  onCheckReconciliation,
  onRetry,
  pinnedTerminal = false,
  attentionRequired = false,
  dismissPending = false,
  onDismissTerminal,
  attentionResolutionPending = false,
  attentionCandidates = [],
  onResolveAttention,
  csrf,
  onCsrf,
  onSpeakerUpdated,
  selected = false,
  onSelect,
  historyActions,
}: {
  job: TranscriptionJob;
  detail: JobDetailState | undefined;
  outputs: JobOutputsState | undefined;
  reconciliation: OutputReconciliationState | undefined;
  retry: JobRetryState | undefined;
  progress: JobProgressState | undefined;
  onOpen: (jobId: string) => void | Promise<void>;
  onCancel: (jobId: string) => void | Promise<void>;
  cancelPending?: boolean;
  onCheckReconciliation: (jobId: string) => void | Promise<void>;
  onRetry: (jobId: string, trigger: HTMLButtonElement) => void;
  pinnedTerminal?: boolean;
  attentionRequired?: boolean;
  dismissPending?: boolean;
  onDismissTerminal?: (jobId: string) => void | Promise<void>;
  attentionResolutionPending?: boolean;
  attentionCandidates?: JobAttentionCandidate[];
  onResolveAttention?: (
    jobId: string,
    resolution: "acknowledged_no_result" | "linked_later_result",
    linkedJobId?: string,
  ) => void | Promise<void>;
  csrf?: string;
  onCsrf?: (csrf: string) => void;
  onSpeakerUpdated?: (jobId: string) => void | Promise<void>;
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  historyActions?: { selected: boolean; disabled: boolean; onSelect: (selected: boolean) => void };
}) {
  const detailedJob = detail?.job;
  const terminal = ["completed", "failed", "cancelled"].includes(job.status);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [speakerView, setSpeakerView] = useState(false);
  const attentionDetails = useRef<HTMLDetailsElement>(null);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  useEffect(() => {
    let frame = 0;
    const openRequested = () => {
      if (window.location.hash !== `#job-${job.id}`) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (window.location.hash !== `#job-${job.id}`) return;
        const card = Array.from(document.querySelectorAll<HTMLElement>("[data-job-id]")).find((node) => node.dataset.jobId === job.id);
        if (!card?.isConnected) return;
        for (let parent=card.parentElement; parent; parent=parent.parentElement) if (parent instanceof HTMLDetailsElement) parent.open=true;
        card.tabIndex=-1;
        (card.querySelector<HTMLButtonElement>("button[aria-expanded]") ?? card).focus({preventScroll:true});
        card.scrollIntoView?.({block:"start"});
        setDetailsOpen(true);
        void openRef.current(job.id);
      });
    };
    openRequested();
    window.addEventListener("hashchange", openRequested);
    return () => { window.cancelAnimationFrame(frame); window.removeEventListener("hashchange", openRequested); };
  }, [job.id]);
  const ready = job.status === "completed";
  const title = jobTitle(job);
  const primaryUrl = job.primary_output_url ?? outputs?.data?.outputs.find((output) => output.link_available)?.web_view_url ?? null;
  const folderUrl = job.output_folder?.web_view_url;
  const folderActions = folderUrl && isApprovedOutputUrl(folderUrl)
    ? [{ id: "folder", label: "Открыть папку результата", href: folderUrl }]
    : [];
  const canCancel = job.status === "queued" || (job.status === "processing" && !job.cancel_requested_at);
  const openRecord = () => {
    if (attentionDetails.current) attentionDetails.current.open = true;
    else if (ready) setDetailsOpen(true);
    void onOpen(job.id);
  };
  const [linkedJobId, setLinkedJobId] = useState("");
  const selectedCandidate = attentionCandidates.some((candidate) => candidate.id === linkedJobId);
  const closeDetails = () => {
    if (window.location.hash === `#job-${job.id}`) window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
    setDetailsOpen(false);
    setSpeakerView(false);
  };
  const confirmNoResult = () => {
    if (window.confirm(
      "Закрыть ошибку и убрать задачу в историю? Вы подтверждаете, что готового документа нет. Провайдер мог уже списать средства. Новая транскрибация не запустится автоматически: её можно будет создать отдельно. Решение сохранится в журнале.",
    )) {
      void onResolveAttention?.(job.id, "acknowledged_no_result");
    }
  };
  const body = (
    <>
      <div className="job-detail-content" hidden={speakerView}>
        {ready && detailedJob && <p className="muted">
          {primaryUrl ? "Документ готов" : "Обработка завершена"} · {detailedJob.output_provider === "yandex_disk" ? "Яндекс Диск" : detailedJob.output_provider === "google_drive" ? "Google Drive" : "Назначение не указано"}
          {" · "}Файлов: {detailedJob.source_count} · {transcriptionLanguageModeLabel(detailedJob.language_mode)}
          {detailedJob.source_duration_seconds != null && <> · {formatMediaTimestamp(detailedJob.source_duration_seconds)}</>}
        </p>}
        <JobStageHistory jobId={job.id} kind="transcription" />
        {!terminal && <JobProgressPipeline jobId={job.id} state={progress} />}
        {!ready && <JobCardActions
          job={job}
          onOpen={onOpen}
          onCancel={onCancel}
          canAbandonRecovery={cancellableRecovery(job, detailedJob)}
          cancelPending={cancelPending}
        />}
        {detail?.loading && <p role="status">Загрузка деталей задачи…</p>}
        {detail?.error && <p className="error">{detail.error}</p>}
        {outputs?.loading && <p role="status">Загрузка результатов…</p>}
        {outputs?.error && <p className="error">{outputs.error}</p>}
        {!attentionRequired && reconciliation?.data?.available && (
          <OutputReconciliationNotice
            outputProvider={job.output_provider}
            jobId={job.id}
            state={reconciliation}
            onCheck={onCheckReconciliation}
          />
        )}
        {outputs?.data && <JobOutputsSection jobId={job.id} data={outputs.data} primaryUrl={ready ? primaryUrl : null} />}
        {csrf && onCsrf && detailedJob?.sources?.map(source => source.server_copy && <ServerCopy
          key={source.position} name={source.original_filename} state={source.server_copy} csrf={csrf} onCsrf={onCsrf}
          path={`/jobs/${job.id}/sources/${source.position}`} />)}
        {detailedJob && (
            <JobDetailSection
              job={detailedJob}
              outputs={outputs?.data ?? null}
              retry={retry}
              onRetry={onRetry}
            />
        )}
      </div>
      {detailedJob && csrf && onCsrf && onSpeakerUpdated && (
        <SpeakerIdentityPanel
          job={detailedJob}
          csrf={csrf}
          onCsrf={onCsrf}
          onJobUpdated={() => onSpeakerUpdated(detailedJob.id)}
          onViewChange={ready ? setSpeakerView : undefined}
        />
      )}
    </>
  );

  return (
    <article
      className={`source-card ${terminal ? "terminal-job" : ""}${
        pinnedTerminal ? " pinned-terminal-job" : ""
      }`}
      data-job-id={job.id}
    >
      {onSelect && <label className="check-row"><input type="checkbox" checked={selected} onChange={(e) => onSelect(e.target.checked)} aria-label={`Выбрать задачу: ${jobTitle(job)}`} />Выбрать</label>}
      <JobCardSummary job={job} />
      {job.provider === "nemotron" && job.status === "queued" && <p className="notice">
        Откройте VoiceOps Companion на рабочем компьютере и запустите обработчик. Когда компьютер будет готов, Studio продолжит эту задачу.
      </p>}
      {!terminal && <div className="job-actions">
        <ActionMenu label={`Действия задания: ${title}`} title={title} items={[
          { id: "state", label: "Открыть состояние", onSelect: openRecord },
          ...(canCancel ? [{ id: "cancel", label: "Отменить задание…", danger: true,
            disabled: cancelPending, onSelect: () => void onCancel(job.id) }] : []),
        ]} />
      </div>}
      {historyActions && <div className="job-actions">
        <ActionMenu label={`Действия с записью: ${title}`} title={title} items={[
          { id: "open", label: "Открыть запись", onSelect: openRecord },
          { id: "select", label: historyActions.selected ? "Снять выбор" : "Выбрать запись",
            disabled: historyActions.disabled, onSelect: () => historyActions.onSelect(!historyActions.selected) },
          ...folderActions,
        ]} />
      </div>}
      {ready && <div className="job-actions">
        {!detailsOpen && isApprovedOutputUrl(primaryUrl) && <ResourceExternalLink href={primaryUrl!} label="Открыть документ" ariaLabel="Открыть документ" />}
        <button type="button" aria-expanded={detailsOpen} onClick={() => {
          setDetailsOpen(!detailsOpen);
          if (!detailsOpen && (!detail?.job || !outputs?.data) && !detail?.loading) void onOpen(job.id);
        }}>{detailsOpen ? "Скрыть детали" : "Показать результаты и детали"}</button>
        {!historyActions && folderActions.length > 0 && <ActionMenu
          label={`Другие действия: ${jobTitle(job)}`}
          items={folderActions} />}
      </div>}
      {pinnedTerminal && (
        <div
          className={`job-terminal-notice job-terminal-notice-${job.status}`}
          role={job.status === "failed" ? "alert" : "status"}
          aria-live={job.status === "failed" ? "assertive" : "polite"}
        >
          <strong>
            {attentionRequired
              ? "Эта задача требует решения и сохранена после очистки истории."
              : job.status === "completed"
              ? "Задача завершена — документ доступен по кнопке результата."
              : job.status === "failed"
                ? "Задача завершилась ошибкой."
                : "Задача отменена."}
          </strong>
          {attentionRequired && (
            <div className="attention-resolution-controls">
              <button
                type="button"
                className="danger"
                disabled={attentionResolutionPending || !onResolveAttention}
                aria-busy={attentionResolutionPending}
                onClick={confirmNoResult}
              >
                Закрыть ошибку и убрать в историю
              </button>
              <p>
                Закрывайте ошибку, если готового документа нет. Возможный расход
                провайдера и история операции сохранятся. После подтверждения можно
                создать новую транскрибацию отдельно.
              </p>
              {reconciliation?.data?.available ? (
                <button
                  type="button"
                  className="secondary"
                  disabled={attentionResolutionPending || reconciliation.checking}
                  onClick={() => onCheckReconciliation(job.id)}
                >
                  Проверить результат ещё раз
                </button>
              ) : (
                <p className="muted">
                  {reconciliation?.data
                    ? "Автоматическая проверка результата сейчас недоступна. Отсутствие документа не подтверждено; при необходимости проверьте папку результата вручную."
                    : "Доступность автоматической проверки ещё не подтверждена."}
                </p>
              )}
              {reconciliation?.message && <p role="status">{reconciliation.message}</p>}
              {reconciliation?.error && <p className="error">{reconciliation.error}</p>}
              {!reconciliation?.data && (
                <button type="button" disabled={reconciliation?.loading} onClick={() => void onOpen(job.id)}>
                  Обновить доступные действия
                </button>
              )}
              {attentionCandidates.length > 0 && (
                <label>
                  Более поздний подтверждённый результат
                  <select
                    value={selectedCandidate ? linkedJobId : ""}
                    disabled={attentionResolutionPending}
                    onChange={(event) => setLinkedJobId(event.target.value)}
                  >
                    <option value="">Выберите задачу</option>
                    {attentionCandidates.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {jobTitle(candidate)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div className="actions">
                {attentionCandidates.length > 0 && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={!selectedCandidate || attentionResolutionPending}
                    onClick={() =>
                      onResolveAttention?.(
                        job.id,
                        "linked_later_result",
                        linkedJobId,
                      )
                    }
                  >
                    Связать и убрать в историю
                  </button>
                )}
              </div>
            </div>
          )}
          {!attentionRequired && (
            <button
              className="secondary"
              type="button"
              disabled={dismissPending}
              aria-busy={dismissPending}
              onClick={() => onDismissTerminal?.(job.id)}
            >
              Убрать в историю
            </button>
          )}
        </div>
      )}
      {attentionRequired ? (
        <details className="attention-job-details" ref={attentionDetails}>
          <summary>Показать детали старой ошибки</summary>
          {body}
        </details>
      ) : ready ? detailsOpen && <DetailDrawer title={speakerView ? "Имена и роли спикеров" : jobTitle(job)} onClose={closeDetails}
        layout={speakerView ? "speaker-markup" : undefined}
        actions={!speakerView && isApprovedOutputUrl(primaryUrl) && <ResourceExternalLink href={primaryUrl!} label="Открыть документ" ariaLabel="Открыть документ" />}>
        {body}
      </DetailDrawer> : body}
    </article>
  );
}
