import { ManagedDownload } from "./ManagedDownload";
import { useEffect, useRef, useState } from "react";
import { ApiError, api, mutateWithCsrfRetry } from "./apiClient";

type DownloadState = { state: "idle" | "preparing" | "ready" | "failed"; percent: number; reason?: string | null };
type Props = { managed?: boolean; filename?: string | null; jobId: string; csrf: string; onCsrf: (value: string) => void; preview?: boolean; initialActive?: boolean; onActiveChange?: (jobId: string, active: boolean) => void };

function parseDownload(value: unknown): DownloadState {
  const status = value as DownloadState | null;
  if (!status || !["preparing", "ready", "failed"].includes(status.state)
    || !Number.isFinite(status.percent) || status.percent < 0 || status.percent > 100) {
    throw new Error("invalid_download_status");
  }
  return status;
}

function failureReason(error: unknown) {
  if (error instanceof ApiError && error.data && typeof error.data === "object") {
    const detail = (error.data as { detail?: { reason?: string } }).detail;
    if (typeof detail?.reason === "string") return detail.reason;
  }
  return "download_failed";
}

function message(reason?: string | null) {
  return ({
    download_busy: "Сейчас готовится другой файл. Повторите скачивание после его завершения.",
    download_expired: "Временный файл уже очищен. Подготовьте его заново, пока исходники доступны.",
    source_unavailable: "Исходники больше недоступны. Откройте сохранённую копию в Google Drive или добавьте исходники заново.",
    source_version_unavailable: "Прежняя версия исходника Google Drive не зафиксирована. Откройте сохранённую копию результата или добавьте исходники заново.",
    timeline_unavailable: "Не удалось подтвердить сохранённую карту обработки. Откройте копию результата на диске или создайте новую обработку из доступных исходников.",
    no_retained_audio: "После удаления пауз не осталось звука. Измените настройки пауз или выберите другой диапазон.",
    output_copy_changed: "Копия на Google Drive изменена и не была перезаписана. Можно скачать результат из Studio, пока доступны исходники, или создать новую обработку.",
    lease_unavailable: "Файл сейчас используется другой операцией. Дождитесь её завершения и повторите.",
  } as Record<string, string>)[reason ?? ""] ?? "Не удалось подготовить скачивание. Параметры сохранены; повторите позже.";
}

export function AudioResultDownload({ managed, filename, jobId, csrf, onCsrf, preview = false, initialActive = false, onActiveChange }: Props) {
  const [download, setDownload] = useState<DownloadState>({ state: initialActive ? "preparing" : "idle", percent: 0 });
  const [cancelling, setCancelling] = useState(false);
  const [cancelUnconfirmed, setCancelUnconfirmed] = useState(false);
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const reportedActive = useRef(false);
  const statusGeneration = useRef(0);
  const cancelInFlight = useRef(false);
  const cancelled = download.state === "failed" && download.reason === "cancellation_requested";

  useEffect(() => {
    const active = download.state === "preparing" || download.state === "ready";
    if (reportedActive.current === active) return;
    reportedActive.current = active;
    onActiveChange?.(jobId, active);
  }, [download.state, jobId, onActiveChange]);

  useEffect(() => {
    if (download.state !== "preparing" && !cancelUnconfirmed) return;
    const controller = new AbortController();
    let polling = false;
    const timer = window.setInterval(() => {
      if (polling || cancelInFlight.current) return;
      polling = true;
      const generation = statusGeneration.current;
      void api<unknown>(`/audio-preparations/${jobId}/download/status`, { cache: "no-store", signal: controller.signal })
        .then((value) => {
          if (controller.signal.aborted || generation !== statusGeneration.current) return;
          const next = parseDownload(value);
          setDownload(next);
          if (next.state !== "preparing") {
            setCancelling(false);
            setCancelUnconfirmed(false);
          }
        })
        .catch((error) => {
          if (controller.signal.aborted || generation !== statusGeneration.current) return;
          const reason = failureReason(error);
          if ((cancelling || cancelUnconfirmed) && reason === "download_failed") {
            setCancelUnconfirmed(true);
            return;
          }
          setCancelling(false);
          setCancelUnconfirmed(false);
          setDownload({ state: "failed", percent: 0, reason });
        })
        .finally(() => { polling = false; });
    }, 2000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [cancelUnconfirmed, cancelling, download.state, jobId]);

  async function prepare() {
    statusGeneration.current += 1;
    setPlaybackFailed(false);
    setCancelling(false);
    setCancelUnconfirmed(false);
    setDownload({ state: "preparing", percent: 0 });
    try {
      setDownload(parseDownload(await mutateWithCsrfRetry(`/audio-preparations/${jobId}/${preview ? "preview-audio" : "download"}`, csrf, onCsrf, { method: "POST" })));
    } catch (error) {
      setDownload({ state: "failed", percent: 0, reason: failureReason(error) });
    }
  }

  async function cancel() {
    if (cancelInFlight.current) return;
    cancelInFlight.current = true;
    statusGeneration.current += 1;
    setCancelling(true);
    try {
      const value = await mutateWithCsrfRetry<unknown>(`/audio-preparations/${jobId}/download/cancel`, csrf, onCsrf, { method: "POST" });
      const result = value as { state?: string };
      if (result.state === "failed") {
        statusGeneration.current += 1;
        setDownload(parseDownload(value));
        setCancelling(false);
        setCancelUnconfirmed(false);
      }
    } catch {
      setCancelling(false);
      setCancelUnconfirmed(true);
    } finally {
      cancelInFlight.current = false;
    }
  }

  return <div className="audio-download-action">
    {download.state === "ready" && !preview && !cancelling && !cancelUnconfirmed
      ? <ManagedDownload managed={managed} filename={filename} jobId={jobId} csrf={csrf} onCsrf={onCsrf} label="Скачать файл"
          onFinish={() => setDownload({ state: "idle", percent: 0 })} />
      : download.state !== "ready" && <button className="primary" type="button" disabled={download.state === "preparing"} onClick={() => void prepare()}>
          {download.state === "preparing" ? preview ? "Готовим фрагмент…" : "Готовим скачивание…" : preview ? "Прослушать пример обработки" : "Подготовить файл для скачивания"}
        </button>}
    {download.state === "preparing" && <>
      {!cancelUnconfirmed && <p role="status">{cancelling ? "Отменяем подготовку…" : `Собираем файл из исходников · ${download.percent}%`}</p>}
      <progress aria-label={preview ? "Подготовка примера" : "Подготовка скачивания"} max="100" value={download.percent} />
      <button type="button" disabled={cancelling || cancelUnconfirmed} onClick={() => void cancel()}>{preview ? "Отменить подготовку примера" : "Отменить скачивание"}</button>
    </>}
    {cancelUnconfirmed && <p role="status">Отмена не подтверждена. Проверяем состояние файла…</p>}
    {download.state === "ready" && <button type="button" disabled={cancelling || cancelUnconfirmed} onClick={() => void cancel()}>{preview ? "Закрыть пример" : "Закрыть скачивание"}</button>}
    {download.state === "ready" && cancelling && <p role="status">Отменяем подготовку…</p>}
    {download.state === "ready" && !cancelling && !cancelUnconfirmed && <div>
      <audio controls preload="none" aria-label={preview ? "Прослушать пример обработки" : "Прослушать обработанный результат"} src={`/api/audio-preparations/${jobId}/listen`} onError={() => setPlaybackFailed(true)} />
      <p className="muted">{preview ? "Фрагмент до 30 секунд с выбранными настройками: участок возле первой найденной паузы или начало записи. Это пример, не готовый полный файл. Закройте пример перед запуском полной обработки." : "Можно прослушать результат перед скачиванием."} Временный файл доступен 15 минут; затем его можно собрать заново.</p>
      {playbackFailed && <p role="alert" className="error">Не удалось воспроизвести {preview ? "пример" : "файл"} в браузере. Причиной может быть формат, сетевой сбой или ограничение браузера. {preview ? "Закройте пример и повторите позже." : "Скачайте файл для внешнего плеера. Повторная подготовка нужна, только если срок доступа к файлу истёк."}</p>}
    </div>}
    {cancelled && <div className="notice" role="status">
      <strong>{preview ? "Подготовка примера отменена" : "Подготовка скачивания отменена"}</strong>
      <p>Параметры обработки сохранены.</p>
    </div>}
    {download.state === "failed" && !cancelled && <p role="alert" className="error">{message(download.reason)}</p>}
  </div>;
}
