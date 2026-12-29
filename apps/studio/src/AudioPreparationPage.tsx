import { JobStageHistory } from "./JobStageHistory";
import { RetentionControl, retentionPolicy, ServerCopy, type CopyState } from "./ServerCopy";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { lockDocumentScroll } from "./documentScrollLock";
import { ApiError, api, mutateWithCsrfRetry } from "./apiClient";
import { ActionMenu } from "./ActionMenu";
import { SelectionField } from "./SelectionField";
import { useFormDraft } from "./formDrafts";
import { runBoundedRequest } from "./jobMutationRequest";
import { AudioResultDownload } from "./AudioResultDownload";
import { AudioWaveform } from "./AudioWaveform";
import { WorkProgressDetail, type WorkProgress } from "./WorkProgress";
import { AudioTrimEditor, formatAudioTrimBoundary, type AudioTrim } from "./AudioTrimEditor";
import { audioSourceTitle, audioNamedTitle, audioNamingTemplates, type AudioNamingStyle } from "./audioOutputNaming";
import {
  DirectUploadAmbiguousError,
  directUploadTimeoutMs,
  isMultipartDirectUploadCapability,
  isSafeDirectUploadCapability,
  isSafeMultipartPartCapability,
  parseMultipartStatus,
  uploadFileWithProgress,
  type DirectUploadCapability,
  type DirectUploadProgress,
} from "./directUpload";
import { formatBytes, formatAudioDuration } from "./formatters";
import { DirectDriveUploadPanel } from "./DirectDriveUploadPanel";
import {
  LOCAL_AUDIO_MAX_FILES,
  LOCAL_AUDIO_MAX_INPUT_BYTES,
  processLocalAudioFiles,
  type LocalAudioProgress,
  type LocalAudioResult,
} from "./localAudioProcessing";
import * as googlePicker from "./googlePicker";
import { googlePickerFailureMessage, googlePickerNeedsReconnect } from "./googlePickerErrors";
import { isUsableJobSource, type Source } from "./sourceModel";
import { isSafeDisplayUrl } from "./resourceLinks";
import { diskFailureMessage, openYandexDiskPicker } from "./YandexDiskPicker";
import { parseProjectSourceCollection } from "./projectCollectionContracts";
import { CollectionPagination } from "./CollectionPagination";

type Project = { id: string; title: string };
type AudioJob = {
  id: string;
  status: "preview_queued" | "analyzing" | "preview_ready" | "queued" | "processing" | "cancelled" | "failed" | "completed";
  title: string;
  options?: AudioTrim;
  input_count: number;
  in_history?: boolean;
  inputs: { server_copy?: CopyState | null; position: number; filename: string; source_type: string; ephemeral_reference: boolean }[];
  preview: { input_duration_seconds: number; estimated_output_duration_seconds: number; copy_compatible: boolean; visual?: unknown } | null;
  progress: { percent: number; stage: string; work?: WorkProgress | null };
  output: { download_ready: boolean; export_ready?: boolean; source_id: string | null; regeneration_required?: boolean; filename?: string | null; mime_type?: string | null; google_drive_url: string | null; duration_seconds: number | null } | null;
  recoverable_output?: boolean;
  download_active?: boolean;
  cancel_requested?: boolean;
  output_folder?: { id: string; name: string } | null;
  error_code: string | null;
  finished_at?: string | null;
};

type Props = { csrf: string; onCsrf: (value: string) => void; userId?: string; active?: boolean };
type AudioHistory = {
  jobs: AudioJob[];
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  error: string;
  restart: boolean;
};
const emptyAudioHistory: AudioHistory = {
  jobs: [], nextCursor: null, loaded: false, loading: false, error: "", restart: false,
};
type AudioJobView = { jobId: string; kind: "progress" | "recovery" | "ready" };

const terminal = new Set(["cancelled", "failed", "completed"]);
const pollingStopped = new Set([...terminal, "preview_ready"]);
const driveExportActive = (job: AudioJob) => job.status === "completed" && ["google_drive_export_queued", "google_drive_upload"].includes(job.progress.stage);
const needsPolling = (job: AudioJob) => !pollingStopped.has(job.status) || driveExportActive(job) || job.download_active === true;
function needsSourceRecovery(job: AudioJob) {
  if (job.status === "failed") {
    return job.error_code === "source_unavailable" || job.error_code === "source_version_unavailable";
  }
  return job.status === "completed" && !!job.output?.regeneration_required &&
    !job.output.download_ready && !job.output.export_ready && !job.output.google_drive_url && !job.recoverable_output;
}

function audioTrimRange(options: AudioTrim | undefined) {
  const start = options?.trim_start_seconds ?? 0;
  const end = options?.trim_end_seconds;
  if (start === 0 && end == null) return null;
  return formatAudioTrimBoundary(start) + "–" + (end == null ? "до конца записи" : formatAudioTrimBoundary(end));
}

function readyAudioFormat(job: AudioJob) {
  const mime = job.output?.mime_type;
  if (mime && ["audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"].includes(mime)) return "WAV";
  if (mime && ["audio/flac", "audio/x-flac"].includes(mime)) return "FLAC";
  if (job.options?.output_format === "wav") return "WAV";
  if (job.options?.output_format === "flac") return "FLAC";
  return null;
}

function canExportAudio(job: AudioJob) {
  return job.output?.export_ready ?? job.output?.download_ready ?? false;
}

function canHandoffAudio(job: AudioJob) {
  return canExportAudio(job) || Boolean(job.output?.google_drive_url);
}

const presetDefaults = {
  processing_only: { format: "copy", mono: "preserve", silence: false, threshold: -45, minimum: 1, keep: 0.3 },
  lecture: { format: "flac", mono: "mixdown", silence: true, threshold: -45, minimum: 1.2, keep: 0.35 },
  call: { format: "flac", mono: "mixdown", silence: true, threshold: -45, minimum: 1.8, keep: 0.5 },
} as const;

type UploadProgressView = DirectUploadProgress & {
  filename: string;
  fileIndex: number;
  fileCount: number;
  aggregatePercent: number;
};

type OperationMode = "separate" | "concat";
type ProcessingPath = "studio" | "local";
type SourceMode = "drive" | "yandex" | "local" | "studio" | "direct-drive";
type LocalResultView = LocalAudioResult & { url: string; originalFiles: File[]; processingOptions: import("./localAudioProcessing").LocalAudioOptions; trim?: AudioTrim };

const sourceModes: SourceMode[] = ["local", "studio", "drive", "yandex", "direct-drive"];

const duration = formatAudioDuration;

function parseWorkspace(value: unknown): Project | null {
  const project = value && typeof value === "object" ? (value as { project?: unknown }).project : null;
  return project && typeof project === "object" && typeof (project as Project).id === "string" && typeof (project as Project).title === "string"
    ? (project as Project)
    : null;
}

function parseSources(value: unknown): Source[] {
  const rows = value && typeof value === "object" ? (value as { sources?: unknown }).sources : null;
  return Array.isArray(rows) ? (rows as Source[]).filter((row) => row && typeof row.id === "string") : [];
}

function parseJob(value: unknown): AudioJob {
  if (!value || typeof value !== "object" || typeof (value as AudioJob).id !== "string") throw new Error("Studio вернула некорректное состояние обработки. Обновите страницу и повторите попытку.");
  return value as AudioJob;
}

function sourceCreatedLabel(source: Source | undefined) {
  if (!source?.source_created_at) return "Дата создания не определена";
  const value = new Date(source.source_created_at);
  if (!Number.isFinite(value.getTime())) return "Дата создания не определена";
  return `Создан: ${new Intl.DateTimeFormat("ru-RU", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value)}`;
}

function sourceStem(source: Source | undefined) {
  const name = source?.original_filename?.trim() || "Файл";
  return audioSourceTitle(name) || "Файл";
}

function stageLabel(stage: string) {
  return ({
    preview_queued: "Ожидает проверки",
    validating: "Проверяем файлы",
    analyzing: "Проверяем файлы",
    preview_ready: "Проверка завершена",
    queued: "Ожидает обработки",
    materializing: "Подготавливаем файлы",
    processing: "Обрабатываем аудио",
    storing: "Сохраняем результат",
    audio_download_queued: "Готово · ожидает подготовки скачивания",
    audio_download_rendering: "Готовим скачивание",
    audio_download_ready: "Файл готов для скачивания",
    audio_download_transferring: "Передаём файл",
    google_drive_upload: "Сохраняем копию в Google Drive",
    completed: "Готово",
    google_drive_export_queued: "Готово · ожидает сохранения в Google Drive",
    google_drive_export_failed: "Готово · копия в Google Drive не подтверждена",
    google_drive_export_cancelled: "Готово · сохранение в Google Drive отменено",
    cancelled: "Отменено",
    failed: "Не завершено",
  } as Record<string, string>)[stage] ?? "Выполняется";
}

const audioProgressHeadings: Partial<Record<AudioJob["status"], string>> = {
  completed: "Аудио готово",
  failed: "Обработка не завершена",
  cancelled: "Обработка отменена",
  preview_ready: "Проверка завершена",
};

function preparationProgressLabel(job: AudioJob) {
  if (job.progress.stage !== "processing") return stageLabel(job.progress.stage);
  const trims = (job.options?.trim_start_seconds ?? 0) > 0 || job.options?.trim_end_seconds != null;
  if (job.input_count > 1) return trims ? "Склейка и обрезка" : "Склейка записей";
  return trims ? "Обрезка записи" : stageLabel(job.progress.stage);
}

function errorLabel(code: string | null) {
  return ({
    invalid_input: "Не удалось прочитать один из исходных файлов. Проверьте его целостность и повторите попытку.",
    copy_incompatible: "Файлы нельзя объединить без перекодирования. Выберите WAV или FLAC.",
    channel_unavailable: "Выбранный канал отсутствует в одном из файлов.",
    media_integrity_failed: "Один из файлов повреждён или содержит ошибки декодирования.",
    probe_unavailable: "Studio сейчас не может проверить параметры файла. Выгрузите диагностику и обратитесь к администратору.",
    probe_failed: "Не удалось определить параметры одного из исходных файлов.",
    input_too_large: "Суммарный размер файлов превышает доступное место для обработки. Выберите меньше файлов.",
    source_unavailable: "Один из исходных файлов больше недоступен.",
    source_version_unavailable: "Версия исходника Google Drive не сохранена. Добавьте файл заново: Studio не будет подменять прежнюю запись текущим содержимым.",
    processing_failed: "Studio не смогла обработать выбранные файлы. Выгрузите диагностику для уточнения причины.",
    timeline_unavailable: "Не удалось подтвердить точную шкалу времени результата. Проверьте выбранный диапазон и доступность исходников; затем создайте новую обработку.",
    no_retained_audio: "После удаления пауз не осталось звука. Измените настройки пауз или выберите другой диапазон.",
    output_copy_changed: "Копия на Google Drive изменена и не была перезаписана. Можно скачать результат из Studio, пока доступны исходники, или создать новую обработку.",
    output_copy_unverified: "Не удалось подтвердить содержимое копии на Google Drive. Передача результата остановлена. Можно скачать файл из Studio, пока доступны исходники.",
    processing_timeout: "Обработка превысила допустимое время.",
    output_too_large: "Готовый файл превысил допустимый размер результата. Выберите FLAC/mono или разделите обработку на несколько запусков.",
  } as Record<string, string>)[code ?? ""] ?? "Обработка не завершена. Повторите попытку или выгрузите диагностику.";
}

function localErrorLabel(reason: unknown) {
  const message = reason instanceof Error ? reason.message : "";
  if (message === "local_audio_file_count") return `Локально можно обработать от 1 до ${LOCAL_AUDIO_MAX_FILES} файлов за один запуск.`;
  if (message === "local_audio_size_limit") return `Общий размер локальных файлов не должен превышать ${formatBytes(LOCAL_AUDIO_MAX_INPUT_BYTES)}.`;
  if (message === "local_audio_unbounded_format") return "В браузере можно безопасно обработать только несжатый WAV с одним или двумя каналами. Для других форматов выберите обработку через Studio.";
  if (message === "local_audio_invalid_wav") return "Структура WAV повреждена. Выберите исправную копию или заново экспортируйте запись.";
  if (message === "local_audio_memory_limit") return "Для декодирования этих файлов недостаточно безопасного объёма памяти браузера. Используйте обработку через Studio.";
  if (message === "local_audio_unsupported") return "Этот браузер не поддерживает локальную обработку аудио. Используйте обработку через Studio.";
  if (message.startsWith("local_audio_decode_failed:")) return `Браузер не смог прочитать ${message.split(":").slice(1).join(":")}. Проверьте файл или выберите другой. Обработка через Studio может помочь с форматом, но не исправляет повреждённые данные.`;
  if (message === "local_audio_right_channel_unavailable") return "В одном из файлов нет правого звукового канала.";
  if (message === "local_audio_sample_rate_mismatch") return "Браузер декодировал файлы с разной частотой. Обработайте их через Studio.";
  if (reason instanceof DOMException && reason.name === "AbortError") return "Локальная обработка отменена.";
  return "Локальная обработка не завершена. Попробуйте обработку через Studio или другой поддерживаемый файл.";
}

export function AudioPreparationPage({ csrf, onCsrf, userId, active = true }: Props) {
  const currentKey = userId ? `voiceops.studio.audio-current.v1:${userId}` : null;
  const [expanded, setExpanded] = useState(() => {
    try { return !!currentKey && localStorage.getItem(currentKey) === "expanded"; }
    catch { return false; }
  });
  function toggleCurrent() {
    setExpanded(!expanded);
    try { if (currentKey) localStorage.setItem(currentKey, expanded ? "collapsed" : "expanded"); }
    catch { /* Keep the session preference. */ }
  }
  const historyKey = userId ? `voiceops.studio.audio-history.v1:${userId}` : null;
  const [historyExpanded, setHistoryExpanded] = useState(() => {
    try { return historyKey !== null && localStorage.getItem(historyKey) === "expanded"; }
    catch { return false; }
  });
  const [project, setProject] = useState<Project | null>(null);
  const [sources, setSources] = useState<Source[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [sourceMode, setSourceMode] = useState<SourceMode>("drive");
  const [sourceConnections, setSourceConnections] = useState({ google: "", yandex: "" });
  const [deviceSelection, setDeviceSelection] = useState<{ files: File[]; step: "choose" | "studio" } | null>(null);
  const deviceSourceStep = deviceSelection?.step ?? null;
  const [savedSourceDraft, setSavedSourceDraft] = useState<string[] | null>(null);
  const failedSelection = useRef<string | null>(null);
  const selectionKey = (files: File[]) => JSON.stringify(files.map(file => [file.name, file.lastModified, file.size, file.type]));
  const [autoDelete, setAutoDelete] = useState(true);
  const [audioRetentionDays, setAudioRetentionDays] = useState(7);
  const [processingPath, setProcessingPath] = useState<ProcessingPath>("studio");
  const [localFiles, setLocalFiles] = useState<File[]>([]);
  const [operationMode, setOperationMode] = useState<OperationMode>("separate");
  const [manualOrder, setManualOrder] = useState(false);
  const [ephemeral, setEphemeral] = useState<Set<string>>(new Set());
  const [title, setTitle] = useState("");
  const [namingStyle, setNamingStyle] = useState<AudioNamingStyle>("title");
  const [preset, setPreset] = useState("processing_only");
  const [format, setFormat] = useState("copy");
  const [mono, setMono] = useState("preserve");
  const [silenceEnabled, setSilenceEnabled] = useState(false);
  const [threshold, setThreshold] = useState("-45");
  const [minimum, setMinimum] = useState("1");
  const [keep, setKeep] = useState("0,3");
  const [silenceError, setSilenceError] = useState<{ field: "threshold" | "minimum" | "keep"; message: string } | null>(null);
  const [saveToDrive, setSaveToDrive] = useState(false);
  const [driveFolder, setDriveFolder] = useState<{ id: string; name: string; path?: string } | null>(null);
  const [jobs, setJobs] = useState<AudioJob[]>([]);
  const [supportsCleanup, setSupportsCleanup] = useState(false);
  const [workspaceView, setWorkspaceView] = useState(false);
  const [history, setHistory] = useState(emptyAudioHistory);
  const historyRequest = useRef<AbortController | null>(null);
  const historyInspection = useRef(new Set<string>());
  const historyFocus = useRef<HTMLElement | null>(null);
  const [jobView, setJobView] = useState<AudioJobView | null>(null);
  const resultToFocus = useRef<string | null>(null);
  const [progressFailures, setProgressFailures] = useState<Set<string>>(new Set());
  const latestJobs = useRef(jobs);
  useEffect(() => { latestJobs.current = jobs; }, [jobs]);
  const hasPollingJobs = jobs.some(needsPolling);
  const [dirtyTrims, setDirtyTrims] = useState<Set<string>>(new Set());
  const [activeDownloads, setActiveDownloads] = useState<Set<string>>(new Set());
  const onDownloadActiveChange = useCallback((jobId: string, active: boolean) => {
    setActiveDownloads((current) => {
      const next = new Set(current);
      if (active) next.add(jobId); else next.delete(jobId);
      return next;
    });
    if (!active) void api(`/audio-preparations/${jobId}`, { cache: "no-store" })
      .then((value) => { const updated = parseJob(value); setJobs((current) => current.map((item) => item.id === jobId ? updated : item)); })
      .catch(() => { /* Existing job polling remains the recovery path. */ });
  }, []);
  const [pendingHandoff, setPendingHandoff] = useState<{ jobId: string; action: "transcribe" | "reuse" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorState, setErrorState] = useState({ message: "", googleRecovery: false });
  const error = errorState.message;
  const setError = useCallback((message: string) => setErrorState({ message, googleRecovery: false }), []);
  const [uploadProgress, setUploadProgress] = useState<UploadProgressView | null>(null);
  const [localProgress, setLocalProgress] = useState<LocalAudioProgress | null>(null);
  const [localResults, setLocalResults] = useState<LocalResultView[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const localAbort = useRef<AbortController | null>(null);
  const yandexAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { yandexAbort.current?.abort(); }, []);
  const localResultUrls = useRef<string[]>([]);
  const silenceDetailsRef = useRef<HTMLDetailsElement>(null);
  const thresholdInput = useRef<HTMLInputElement>(null);
  const minimumInput = useRef<HTMLInputElement>(null);
  const keepInput = useRef<HTMLInputElement>(null);
  const inputSection = useRef<HTMLElement>(null);
  const savedSources = useRef<HTMLDialogElement>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const openSourcesButton = useRef<HTMLButtonElement>(null);
  const deviceSourceHeading = useRef<HTMLParagraphElement>(null);
  const audioRetentionSelect = useRef<HTMLInputElement>(null);
  const resultsSection = useRef<HTMLElement>(null);
  const nextStepFocus = useRef<"heading" | "open-sources" | "results" | "job-result" | null>(null);
  const errorAlert = useRef<HTMLDivElement>(null);
  const focusOperationError = useRef(false);
  const [draftRestored, setDraftRestored] = useState(false);
  useFormDraft(project ? `audio:${project.id}` : null,
    { title, namingStyle, preset, format, mono, silenceEnabled, threshold, minimum, keep,
      sourceMode, operationMode, autoDelete, audioRetentionDays, selected, saveToDrive,
      driveFolder, localFileCount: localFiles.length },
    (value) => {
      if (!value || typeof value !== "object") return;
      const draft = value as Record<string, unknown>;
      const strings: [string, (value: string) => void, number][] = [
        ["title", setTitle, 160], ["threshold", setThreshold, 20], ["minimum", setMinimum, 20], ["keep", setKeep, 20],
      ];
      for (const [key, set, length] of strings) if (typeof draft[key] === "string" && draft[key].length <= length) set(draft[key]);
      if (["processing_only", "lecture", "call"].includes(String(draft.preset))) setPreset(String(draft.preset));
      if (["copy", "flac", "wav"].includes(String(draft.format))) setFormat(String(draft.format));
      if (["preserve", "mixdown", "left", "right"].includes(String(draft.mono))) setMono(String(draft.mono));
      if (["title", "date", "dateTime"].includes(String(draft.namingStyle))) setNamingStyle(draft.namingStyle as AudioNamingStyle);
      if (sourceModes.includes(draft.sourceMode as SourceMode)) setSourceMode(draft.sourceMode as SourceMode);
      if (["separate", "concat"].includes(String(draft.operationMode))) setOperationMode(draft.operationMode as OperationMode);
      if (typeof draft.autoDelete === "boolean") setAutoDelete(draft.autoDelete);
      if ([3, 7, 30].includes(Number(draft.audioRetentionDays))) setAudioRetentionDays(Number(draft.audioRetentionDays));
      if (typeof draft.silenceEnabled === "boolean") setSilenceEnabled(draft.silenceEnabled);
      if (typeof draft.saveToDrive === "boolean") setSaveToDrive(draft.saveToDrive);
      if (Array.isArray(draft.selected) && draft.selected.length <= 50 && draft.selected.every((id) => typeof id === "string" && id.length <= 100)) setSelected(draft.selected);
      const folder = draft.driveFolder as { id?: unknown; name?: unknown; path?: unknown } | null;
      if (folder && typeof folder.id === "string" && folder.id.length <= 256 && typeof folder.name === "string" && folder.name.length <= 512) {
        const path = typeof folder.path === "string" && folder.path.length <= 4096 ? folder.path : undefined;
        setDriveFolder({ id: folder.id, name: folder.name, path });
      }
      setDraftRestored(true);
    });
  useEffect(() => {
    if (!error || !focusOperationError.current) return;
    focusOperationError.current = false;
    errorAlert.current?.focus();
    errorAlert.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);
  const directDrive = sourceMode === "direct-drive";
  const selectingInput = directDrive;
  useLayoutEffect(() => {
    const target = nextStepFocus.current;
    nextStepFocus.current = null;
    if (target === "heading") stepHeading.current?.focus();
    if (target === "open-sources") openSourcesButton.current?.focus();
    if (target === "results") resultsSection.current?.focus();
    if (target === "job-result") {
      const card = document.getElementById("audio-preparation-result-" + resultToFocus.current);
      (card ?? resultsSection.current)?.focus();
      resultToFocus.current = null;
    }
    if (!jobView && historyFocus.current) {
      if (historyFocus.current.isConnected) historyFocus.current.focus();
      else document.getElementById("audio-preparation-history-toggle")?.focus();
      historyFocus.current = null;
    }
  }, [selectingInput, jobView, deviceSourceStep, busy]);

  useLayoutEffect(() => {
    if (deviceSelection?.step === "choose") deviceSourceHeading.current?.focus();
    if (deviceSelection?.step === "studio") audioRetentionSelect.current?.focus();
  }, [deviceSelection]);

  const savedPickerOpen = active && savedSourceDraft !== null;
  useEffect(() => {
    if (!active) {
      setSavedSourceDraft(null);
      setDeviceSelection(null);
    }
  }, [active]);
  useEffect(() => {
    const dialog = savedSources.current;
    if (!savedPickerOpen || !dialog) return;
    const trigger = document.activeElement;
    const unlock = lockDocumentScroll();
    if (dialog.showModal) dialog.showModal();
    else dialog.setAttribute("open", "");
    dialog.querySelector<HTMLElement>("h2")?.focus();
    return () => {
      if (dialog.open && dialog.close) dialog.close();
      else dialog.removeAttribute("open");
      unlock();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [savedPickerOpen]);

  useEffect(() => {
    if (!active) return;
    let current = true;
    async function readConnection(path: string) {
      try {
        const result = await runBoundedRequest((signal) => api<{
          connected?: boolean;
          configured?: boolean;
          reconnect_required?: boolean;
        }>(path, { signal }));
        if (result.status !== "completed") return "Статус подключения недоступен";
        if (result.value?.reconnect_required) return "Нужно переподключить диск";
        if (result.value?.configured === false) return "Подключение недоступно";
        if (result.value?.connected === true) return "Диск подключён";
        if (result.value?.connected === false) return "Диск не подключён";
      } catch {
        // The picker reports connection errors independently when opened.
      }
      return "Статус подключения недоступен";
    }
    void Promise.all([readConnection("/google/connection"), readConnection("/yandex/connection")])
      .then(([google, yandex]) => {
        if (current) setSourceConnections({ google, yandex });
      });
    return () => { current = false; };
  }, [active]);

  function openSourceStep() {
    historyFocus.current = null;
    if (jobView || directDrive) nextStepFocus.current = "open-sources";
    else openSourcesButton.current?.focus();
    setDeviceSelection(null);
  }

  function closeDeviceSources() {
    setDeviceSelection(null);
    openSourcesButton.current?.focus();
  }

  function returnToPreparation() {
    if (directDrive || deviceSourceStep) nextStepFocus.current = "open-sources";
    setDeviceSelection(null);
    if (directDrive) setSourceMode("drive");
  }

  function openUnprocessedDriveUpload() {
    nextStepFocus.current = "heading";
    setDeviceSelection(null);
    setError("");
    setSourceMode("direct-drive");
  }

  const chooseDifferentSource = () => {
    setSelected([]);
    openSourceStep();
  };

  const usable = useMemo(() => sources.filter(isUsableJobSource), [sources]);
  const unavailableSelected = selected.filter(id => !usable.some(source => source.id === id));
  const orderedSelected = useMemo(() => {
    if (manualOrder) return selected;
    const position = new Map(selected.map((id, index) => [id, index]));
    return [...selected].sort((leftId, rightId) => {
      const left = sources.find((source) => source.id === leftId);
      const right = sources.find((source) => source.id === rightId);
      const leftTime = left?.source_created_at ? Date.parse(left.source_created_at) : Number.NaN;
      const rightTime = right?.source_created_at ? Date.parse(right.source_created_at) : Number.NaN;
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) return leftTime - rightTime;
      if (Number.isFinite(leftTime) !== Number.isFinite(rightTime)) return Number.isFinite(leftTime) ? -1 : 1;
      return (position.get(leftId) ?? 0) - (position.get(rightId) ?? 0);
    });
  }, [manualOrder, selected, sources]);
  const planCount = processingPath === "local" ? localFiles.length : selected.length;
  const namingInputs = processingPath === "studio" ? orderedSelected.map((id) => sources.find((source) => source.id === id)) : [];
  const namingDates = (operationMode === "concat" ? namingInputs : namingInputs.slice(0, 1))
    .flatMap((source) => source?.source_created_at && Number.isFinite(Date.parse(source.source_created_at)) ? [source.source_created_at] : [])
    .sort((left, right) => Date.parse(left) - Date.parse(right));
  const namingSourceTitle = processingPath === "studio" ? sourceStem(namingInputs[0]) : audioSourceTitle(localFiles[0]?.name ?? "Файл");
  const namingTitle = title.trim() ? planCount > 1 && operationMode === "separate" ? `${title.trim()} — ${namingSourceTitle}` : title.trim() : namingSourceTitle;
  const namingPreview = audioNamedTitle(namingTitle, namingStyle, namingDates[0]);

  useEffect(() => () => {
    localAbort.current?.abort();
    localResultUrls.current.forEach((url) => URL.revokeObjectURL(url));
  }, []);

  async function mutate<T>(path: string, options: RequestInit) {
    return mutateWithCsrfRetry<T>(path, csrf, onCsrf, options);
  }

  async function reloadSources(projectId: string) {
    setSources(parseSources(await api(`/projects/${projectId}/sources`, { cache: "no-store" })));
  }

  useEffect(() => {
    let active = true;
    setBusy(true);
    void mutate<unknown>("/transcriptions/workspace", { method: "POST" })
      .then(async (value) => {
        const workspace = parseWorkspace(value);
        if (!workspace) throw new Error("Не удалось подготовить рабочую область.");
        if (!active) return;
        setProject(workspace);
        await reloadSources(workspace.id);
        const collection = await api<{ jobs?: unknown[]; view?: string; result_cleanup_supported?: boolean }>(
          `/projects/${workspace.id}/audio-preparations?view=workspace`, { cache: "no-store" },
        );
        if (active) {
          setJobs(Array.isArray(collection?.jobs) ? collection.jobs.map(parseJob) : []);
          setWorkspaceView(collection?.view === "workspace");
          setSupportsCleanup(collection?.result_cleanup_supported === true);
        }
      })
      .catch((reason) => active && setError(reason instanceof Error ? reason.message : "Не удалось открыть обработку аудио."))
      .finally(() => active && setBusy(false));
    return () => { active = false; };
  }, []);

  const projectId = project?.id;
  const historyRevision = jobs.filter((job) => terminal.has(job.status) && !historyInspection.current.has(job.id))
    .map((job) => `${job.id}:${job.status}:${job.finished_at ?? ""}`).sort().join("|");

  const loadHistory = useCallback(async (cursor: string | null) => {
    if (!projectId || historyRequest.current) return;
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistory((current) => ({ ...(cursor ? current : emptyAudioHistory), loading: true, error: "" }));
    try {
      const query = new URLSearchParams({ view: "history" });
      if (cursor) query.set("cursor", cursor);
      const page = await api<{ jobs?: unknown[]; next_cursor?: unknown }>(
        `/projects/${projectId}/audio-preparations?${query}`, { cache: "no-store", signal: controller.signal },
      );
      if (!page || !Array.isArray(page.jobs) || !(page.next_cursor === null ||
          (typeof page.next_cursor === "string" && /^[A-Za-z0-9_-]{1,1200}$/.test(page.next_cursor)))) {
        throw new Error("Invalid history page");
      }
      const rows = page.jobs.map(parseJob);
      const nextCursor = page.next_cursor;
      if (!controller.signal.aborted) setHistory((current) => {
        const unique = new Map((cursor ? current.jobs : []).map((job) => [job.id, job]));
        for (const row of rows) unique.set(row.id, row);
        return { ...emptyAudioHistory, jobs: [...unique.values()], nextCursor, loaded: true };
      });
    } catch (reason) {
      const restart = Boolean(cursor && reason instanceof ApiError && reason.status === 422);
      if (!controller.signal.aborted) setHistory((current) => ({
        ...current, loading: false, restart, error: restart
          ? "История изменилась. Загрузите её заново."
          : "Не удалось загрузить историю подготовки аудио.",
      }));
    } finally {
      if (historyRequest.current === controller) historyRequest.current = null;
    }
  }, [projectId]);

  useEffect(() => {
    if (!active || !historyExpanded || !projectId) return;
    void loadHistory(null);
    return () => {
      historyRequest.current?.abort();
      historyRequest.current = null;
    };
  }, [active, historyExpanded, historyRevision, loadHistory, projectId]);

  function toggleHistory() {
    const expanded = !historyExpanded;
    setHistoryExpanded(expanded);
    try {
      if (historyKey) localStorage.setItem(historyKey, expanded ? "expanded" : "collapsed");
    } catch { /* The panel remains available with in-memory preference. */ }
  }

  useEffect(() => {
    if (!hasPollingJobs) return;
    const controller = new AbortController();
    const pending = new Set<string>();

    const setProgressFailure = (id: string, failed: boolean) => {
      setProgressFailures((current) => {
        if (current.has(id) === failed) return current;
        const next = new Set(current);
        if (failed) next.add(id); else next.delete(id);
        return next;
      });
    };

    const timer = window.setInterval(() => {
      for (const before of latestJobs.current) {
        const id = before.id;
        if (!needsPolling(before) || pending.has(id)) continue;
        pending.add(id);
        void api<unknown>(`/audio-preparations/${id}`, { cache: "no-store", signal: controller.signal })
          .then(parseJob)
          .then((updated) => {
            if (controller.signal.aborted) return;
            setProgressFailure(id, false);
            setJobs((current) => current.map((job) => job === before ? updated : job));
          })
          .catch(() => {
            if (!controller.signal.aborted && latestJobs.current.includes(before)) setProgressFailure(id, true);
          })
          .finally(() => { pending.delete(id); });
      }
    }, 1500);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [hasPollingJobs]);

  function applySavedSources() {
    if (!savedSourceDraft) return;
    const usableIds = new Set(usable.map((source) => source.id));
    const next = savedSourceDraft.filter((id) => usableIds.has(id) || selected.includes(id));
    setSavedSourceDraft(null);
    if (next.length === selected.length && next.every((id, index) => id === selected[index])) return;
    if (processingPath === "local") setFormat("copy");
    setProcessingPath("studio");
    setLocalFiles([]);
    setSelected(next);
    setManualOrder(false);
  }

  function move(index: number, offset: number) {
    if (processingPath === "local") {
      setLocalFiles((current) => {
        const next = [...current];
        const target = index + offset;
        if (target < 0 || target >= next.length) return current;
        [next[index], next[target]] = [next[target], next[index]];
        return next;
      });
      return;
    }
    setSelected(() => {
      const next = [...orderedSelected];
      const target = index + offset;
      if (target < 0 || target >= next.length) return next;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setManualOrder(true);
  }

  function applyPreset(value: keyof typeof presetDefaults) {
    const next = presetDefaults[value];
    setPreset(value); setFormat(processingPath === "local" ? "wav" : next.format); setMono(next.mono); setSilenceEnabled(next.silence);
    setThreshold(String(next.threshold)); setMinimum(String(next.minimum).replace(".", ",")); setKeep(String(next.keep).replace(".", ","));
  }

  function applyFormat(value: string) {
    if (processingPath === "local") return;
    setFormat(value);
    if (value === "copy") { setMono("preserve"); setSilenceEnabled(false); }
  }

  function applyMono(value: string) {
    setMono(value);
    if (value !== "preserve" && format === "copy") setFormat("flac");
  }

  function applySilence(enabled: boolean) {
    setSilenceEnabled(enabled);
    if (enabled && format === "copy") setFormat("flac");
  }

  const applyOutputSource = useCallback(async (sourceId: string, action: "transcribe" | "reuse") => {
    if (action === "transcribe") {
      window.dispatchEvent(new CustomEvent("studio:transcribe-source", { detail: { sourceId } }));
      return;
    }
    if (!project) return;
    const response = await api(`/projects/${project.id}/sources`, { cache: "no-store" });
    setSources(parseSources(response));
    setSelected([sourceId]);
    setProcessingPath("studio");
    setLocalFiles([]);
    setEphemeral(new Set());
    setSourceMode("studio");
    setJobView(null);
  }, [project]);

  async function useOutput(job: AudioJob, action: "transcribe" | "reuse") {
    if (busy || pendingHandoff) return;
    if (job.output?.source_id) {
      await applyOutputSource(job.output.source_id, action);
      return;
    }
    if (!job.output?.google_drive_url) {
      const queued = await saveResultToDrive(job);
      if (queued) setPendingHandoff({ jobId: job.id, action });
      return;
    }
    setBusy(true);
    setError("");
    try {
      const source = await mutate<Source>(`/audio-preparations/${job.id}/reuse-source`, { method: "POST" });
      await applyOutputSource(source.id, action);
    } catch (reason) {
      reportDriveFailure(reason, "Не удалось передать копию из Google Drive. Проверьте подключение и доступ к файлу.");
    } finally { setBusy(false); }
  }

  useEffect(() => {
    if (!pendingHandoff) return;
    const job = jobs.find((item) => item.id === pendingHandoff.jobId);
    if (!job || driveExportActive(job)) return;
    if (!job.output?.google_drive_url) {
      setPendingHandoff(null);
      setError("Копия в Google Drive не сохранена. Повторите передачу результата; скачивание остаётся отдельным действием.");
      return;
    }
    setPendingHandoff(null);
    setBusy(true);
    void mutateWithCsrfRetry<Source>(`/audio-preparations/${job.id}/reuse-source`, csrf, onCsrf, { method: "POST" })
      .then((source) => applyOutputSource(source.id, pendingHandoff.action))
      .catch(() => setError("Не удалось передать копию из Google Drive. Проверьте подключение и повторите передачу результата."))
      .finally(() => setBusy(false));
  }, [jobs, pendingHandoff, csrf, onCsrf, applyOutputSource, setError]);

  async function pickerSession() {
    return mutate<googlePicker.PickerSession>("/google/picker/session", { method: "POST" });
  }

  async function openDrivePicker(mode: "sources" | "output-folder", returnFocusTo?: HTMLElement | null) {
    const result = await googlePicker.openGooglePicker(mode, await pickerSession(), { returnFocusTo });
    if (result.action === "error") throw new Error(result.message);
    return result;
  }

  function reportDriveFailure(reason: unknown, fallback: string) {
    setErrorState({
      message: googlePickerFailureMessage(reason) ?? (reason instanceof Error && !(reason instanceof ApiError) ? reason.message : fallback),
      googleRecovery: googlePickerNeedsReconnect(reason),
    });
  }

  async function addFromDrive() {
    if (!project || busy) return;
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(true); setError("");
    try {
      const result = await openDrivePicker("sources", returnFocusTo);
      if (result.action !== "picked" || result.docs.length === 0) return;
      const response = await mutate<unknown>(`/projects/${project.id}/sources/google-picker`, {
        method: "POST", body: JSON.stringify({ file_ids: result.docs.map((doc) => doc.id) }),
      });
      const added = parseProjectSourceCollection(response, project.id);
      await reloadSources(project.id);
      if (!added) throw new Error("Studio не подтвердила добавление. Проверьте список исходников и повторите выбор.");
      if (processingPath === "local") setFormat("copy");
      setProcessingPath("studio");
      setSourceMode("drive");
      setLocalFiles([]);
      setSelected((current) => [...new Set([...current, ...added.map((source) => source.id)])]);
      if (added.length > 0) returnToPreparation();
    } catch (reason) { reportDriveFailure(reason, "Не удалось добавить Google Drive файлы."); }
    finally { setBusy(false); }
  }

  async function addFromYandex() {
    if (!project || busy || yandexAbort.current) return;
    const controller = new AbortController();
    yandexAbort.current = controller;
    setBusy(true); setError("");
    try {
      const result = await openYandexDiskPicker({ mode: "sources", csrf, onCsrf }, controller.signal);
      if (!result?.resources.length || controller.signal.aborted) return;
      const raw = await mutateWithCsrfRetry<unknown>(`/projects/${project.id}/sources/yandex-disk`, csrf, onCsrf, {
        method: "POST", body: JSON.stringify({ resource_ids: result.resources.map((item) => item.id) }), signal: controller.signal,
      });
      const added = parseProjectSourceCollection(raw, project.id);
      if (!added) throw new Error("invalid_yandex_sources");
      await reloadSources(project.id);
      if (controller.signal.aborted) return;
      if (processingPath === "local") setFormat("copy");
      setProcessingPath("studio"); setSourceMode("yandex"); setLocalFiles([]);
      setSelected((current) => [...new Set([...current, ...added.map((source) => source.id)])]);
      if (added.length > 0) returnToPreparation();
    } catch (reason) { if (!controller.signal.aborted) setError(diskFailureMessage(reason)); }
    finally { if (!controller.signal.aborted) setBusy(false); yandexAbort.current = null; }
  }

  async function chooseOutputFolder() {
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(true); setError("");
    try {
      const result = await openDrivePicker("output-folder", returnFocusTo);
      if (result.action === "picked" && result.docs.length === 1) {
        setDriveFolder({ id: result.docs[0].id, name: result.docs[0].name || "Папка Google Drive", path: result.docs[0].path });
        setSaveToDrive(true);
      }
    } catch (reason) { reportDriveFailure(reason, "Не удалось выбрать папку Google Drive."); }
    finally { setBusy(false); }
  }

  async function readMultipartUploadStatus(sourceId: string, partCount: number) {
    try {
      return parseMultipartStatus(
        await api<unknown>(`/sources/${sourceId}/local-upload/multipart/status`, { cache: "no-store" }),
        partCount,
      );
    } catch {
      return null;
    }
  }

  async function issueMultipartPart(sourceId: string, partNumber: number) {
    const capability = await mutate<unknown>(
      `/sources/${sourceId}/local-upload/multipart/parts/${partNumber}`,
      { method: "POST" },
    );
    if (!isSafeMultipartPartCapability(capability, partNumber)) {
      throw new Error("Studio не смогла подготовить безопасную загрузку части файла в хранилище обработки аудио.");
    }
    return capability;
  }

  async function uploadMultipartFile(
    initiated: DirectUploadCapability,
    file: File,
    onProgress: (progress: DirectUploadProgress) => void,
  ) {
    if (!isMultipartDirectUploadCapability(initiated)) {
      throw new Error("invalid_multipart_capability");
    }
    const { part_count: partCount, part_size_bytes: partSize } = initiated.upload;
    for (let partNumber = 1; partNumber <= partCount; partNumber += 1) {
      const start = (partNumber - 1) * partSize;
      const end = Math.min(file.size, start + partSize);
      const blob = file.slice(start, end, file.type || "application/octet-stream");
      let confirmed = false;
      let transportReason = "Браузер не получил однозначный ответ хранилища.";
      for (let attempt = 0; attempt < 2 && !confirmed; attempt += 1) {
        const capability = await issueMultipartPart(initiated.source_id, partNumber);
        let outcome: { ok: boolean; status: number } | null = null;
        let ambiguous = false;
        try {
          outcome = await uploadFileWithProgress({
            url: capability.upload.url,
            method: capability.upload.method,
            headers: capability.upload.headers,
            file: blob,
            timeoutMs: directUploadTimeoutMs(capability.upload.expires_in),
            onProgress: (progress) => onProgress({
              loadedBytes: Math.min(file.size, start + progress.loadedBytes),
              totalBytes: file.size,
              percent: file.size > 0
                ? Math.min(100, Math.round(((start + progress.loadedBytes) / file.size) * 100))
                : 0,
            }),
          });
        } catch (reason) {
          if (!(reason instanceof DirectUploadAmbiguousError)) throw reason;
          ambiguous = true;
          // Only closed transport codes are translated. Never reflect an arbitrary
          // exception, signed URL or storage identity into the UI.
          transportReason = reason.message === "direct_upload_timeout"
            ? "Истекло время ожидания ответа хранилища."
            : reason.message === "direct_upload_network_error"
              ? "Браузер сообщил о сетевой ошибке или блокировке запроса к хранилищу."
              : reason.message === "direct_upload_aborted"
                ? "Отправка была прервана."
                : "Браузер не получил однозначный ответ хранилища.";
        }
        if (outcome && !outcome.ok) {
          throw new Error(`Хранилище обработки аудио отклонило часть ${partNumber} из ${partCount} (HTTP ${outcome.status}). Загрузка не завершена.`);
        }
        const status = await readMultipartUploadStatus(initiated.source_id, partCount);
        if (!status) {
          throw new Error(`Не удалось проверить приём части ${partNumber} из ${partCount} в хранилище обработки аудио. ${ambiguous ? transportReason + " " : ""}Повторная отправка остановлена до проверки состояния загрузки.`);
        }
        // A different request may have completed this exact owner-scoped session.
        // Completed status intentionally contains no part list: do not re-upload.
        if (status.status === "completed") return;
        confirmed = status.uploadedParts.includes(partNumber);
        if (!confirmed && !ambiguous) {
          throw new Error(`Хранилище ответило на отправку части ${partNumber} из ${partCount}, но проверка Studio пока не подтвердила её сохранение. Загрузка не завершена.`);
        }
      }
      if (!confirmed) {
        throw new Error(`Не удалось загрузить часть ${partNumber} из ${partCount} в хранилище обработки аудио после двух попыток. ${transportReason} Проверка Studio не подтвердила сохранение этой части. Обработка не запускалась.`);
      }
      onProgress({
        loadedBytes: end,
        totalBytes: file.size,
        percent: file.size > 0 ? Math.min(100, Math.round((end / file.size) * 100)) : 0,
      });
    }
    await mutate(`/sources/${initiated.source_id}/local-upload/multipart/complete`, { method: "POST" });
  }

  async function addLocalFiles(files: File[]) {
    if (!project || files.length === 0) return;
    if (processingPath === "local") setFormat("copy");
    setProcessingPath("studio");
    setSourceMode("studio");
    setLocalFiles([]);
    setBusy(true); setError("");
    const uploaded: string[] = [];
    const failures: string[] = [];
    const aggregateTotalBytes = files.reduce((total, file) => total + file.size, 0);
    let aggregateCompletedBytes = 0;
    for (const [fileIndex, file] of files.entries()) {
      try {
        const mime = file.type || "application/octet-stream";
        const initiated = await mutate<unknown>(
          `/projects/${project.id}/sources/local-upload/initiate`,
          { method: "POST", body: JSON.stringify({ original_filename: file.name, mime_type: mime, size_bytes: file.size, reference_class: "audio_processing", ...(supportsCleanup ? retentionPolicy(autoDelete, audioRetentionDays) : { audio_retention_days: audioRetentionDays }) }) },
        );
        if (!isSafeDirectUploadCapability(initiated, mime)) throw new Error(`${file.name}: Studio не смогла подготовить загрузку. Повторите попытку.`);
        const reportProgress = (progress: DirectUploadProgress) => setUploadProgress({
              ...progress,
              filename: file.name,
              fileIndex: fileIndex + 1,
              fileCount: files.length,
              aggregatePercent: aggregateTotalBytes > 0
                ? Math.min(100, Math.round(((aggregateCompletedBytes + progress.loadedBytes) / aggregateTotalBytes) * 100))
                : 0,
            });
        if (isMultipartDirectUploadCapability(initiated)) {
          await uploadMultipartFile(initiated, file, reportProgress);
        } else {
          let put: { ok: boolean; status: number } | null = null;
          try {
            put = await uploadFileWithProgress({
              url: initiated.upload.url,
              method: initiated.upload.method,
              headers: initiated.upload.headers,
              file,
              timeoutMs: directUploadTimeoutMs(initiated.upload.expires_in),
              onProgress: reportProgress,
            });
          } catch (reason) {
            if (!(reason instanceof DirectUploadAmbiguousError)) throw reason;
          }
          if (put !== null && !put.ok) throw new Error(`${file.name}: файл не загрузился. Повторите попытку.`);
          await mutate(`/sources/${initiated.source_id}/local-upload/complete`, { method: "POST" });
        }
        uploaded.push(initiated.source_id);
      } catch (reason) {
        const message = reason instanceof Error && reason.message === "direct_upload_progress_unsupported"
          ? "браузер не поддерживает безопасную загрузку с progress; используйте актуальный Chrome/Edge."
          : reason instanceof Error ? reason.message : "не удалось загрузить файл.";
        failures.push(`${file.name}: ${message}`);
      } finally {
        aggregateCompletedBytes += file.size;
      }
    }
    try {
      if (uploaded.length > 0) await reloadSources(project.id);
      setSelected((current) => [...current, ...uploaded.filter((id) => !current.includes(id))]);
      setEphemeral((current) => new Set([...current, ...uploaded]));
      if (failures.length > 0) {
        if (!uploaded.length) failedSelection.current = selectionKey(files);
        setError(uploaded.length > 0
          ? `Загрузка завершена частично: ${failures.join(" ")}`
          : `Не удалось загрузить файлы: ${failures.join(" ")}`);
      }
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось обновить список загруженных файлов."); }
    finally {
      setBusy(false);
      setUploadProgress(null);
      returnToPreparation();
    }
  }

  function silenceValues() {
    setSilenceError(null);
    if (!silenceEnabled) return { threshold: -45, minimum: 1, keep: 0.3 };
    const reject = (field: "threshold" | "minimum" | "keep", message: string) => {
      setSilenceError({ field, message });
      if (silenceDetailsRef.current) silenceDetailsRef.current.open = true;
      ({ threshold: thresholdInput, minimum: minimumInput, keep: keepInput })[field].current?.focus();
      return null;
    };
    const read = (text: string) => /^-?\d+(?:[,.]\d+)?$/.test(text.trim())
      ? Number(text.trim().replace(",", ".")) : NaN;
    const values = { threshold: read(threshold), minimum: read(minimum), keep: read(keep) };
    if (!Number.isFinite(values.threshold) || values.threshold < -60 || values.threshold > -10) {
      return reject("threshold", "введите число от −60 до −10 dB.");
    }
    if (!Number.isFinite(values.minimum) || values.minimum < 0.2 || values.minimum > 10) {
      return reject("minimum", "Введите число от 0,2 до 10 секунд.");
    }
    if (!Number.isFinite(values.keep) || values.keep < 0 || values.keep > 5 || values.keep > values.minimum) {
      return reject("keep", "Введите число от 0 до 5 секунд, не больше минимальной паузы.");
    }
    return values;
  }

  async function saveResultToDrive(job: AudioJob) {
    if (busy || driveExportActive(job)) return;
    const returnFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setBusy(true);
    setError("");
    try {
      let folderId = job.output_folder?.id;
      if (!folderId) {
        const selected = await openDrivePicker("output-folder", returnFocusTo);
        if (selected.action !== "picked" || selected.docs.length !== 1) return;
        folderId = selected.docs[0].id;
      }
      const updated = parseJob(await mutate(`/audio-preparations/${job.id}/save-to-drive`, {
        method: "POST", body: JSON.stringify({ folder_id: folderId }),
      }));
      setJobs((current) => current.map((item) => item.id === updated.id ? updated : item));
      return updated;
    } catch (reason) {
      reportDriveFailure(reason, "Не удалось начать сохранение в Google Drive. Проверьте подключение, доступ к папке и срок хранения файла, затем повторите.");
    } finally {
      setBusy(false);
    }
  }

  async function createPreview() {
    focusOperationError.current = true;
    if (!project || selected.length === 0) return;
    if (unavailableSelected.length) {
      setError("Часть выбранных файлов больше недоступна. Уберите их или выберите исходники заново.");
      return;
    }
    const values = silenceValues();
    if (!values) return;
    setBusy(true); setError("");
    try {
      const groups = operationMode === "concat"
        ? [orderedSelected]
        : orderedSelected.map((sourceId) => [sourceId]);
      let createdCount = 0;
      for (const group of groups) {
        const source = sources.find((candidate) => candidate.id === group[0]);
        const requestedTitle = title.trim();
        const sourceTitle = sourceStem(source);
        const jobTitle = requestedTitle
          ? groups.length > 1 ? `${requestedTitle} — ${sourceTitle}` : requestedTitle
          : sourceTitle;
        const value = await mutate<unknown>(`/projects/${project.id}/audio-preparations`, {
          method: "POST",
          body: JSON.stringify({
            title: jobTitle,
            source_ids: group,
            ephemeral_source_ids: group.filter((id) => ephemeral.has(id)),
            manual_order: operationMode === "concat" ? manualOrder : true,
            options: { preset, output_format: format, mono_mode: mono, silence_enabled: silenceEnabled, silence_threshold_db: values.threshold, silence_min_duration_seconds: values.minimum, silence_keep_duration_seconds: values.keep, output_name_template: audioNamingTemplates[namingStyle] },
            output_destination: saveToDrive ? "google_drive" : "download",
            output_drive_folder_id: saveToDrive ? driveFolder?.id : null,
          }),
        });
        const job = parseJob(value);
        const position = createdCount++;
        if (workspaceView && !expanded) toggleCurrent();
        setJobs((current) => {
          const previous = current.filter((item) => item.id !== job.id);
          return [...previous.slice(0, position), job, ...previous.slice(position)];
        });
      }
    } catch (reason) {
      const detail = reason instanceof ApiError && reason.data && typeof reason.data === "object" && "detail" in reason.data
        ? reason.data.detail : null;
      setError(detail && typeof detail === "object" && "reason" in detail && detail.reason === "input_too_large"
        ? errorLabel("input_too_large")
        : reason instanceof Error ? reason.message : "Не удалось проверить файлы.");
    }
    finally { setBusy(false); }
  }

  function chooseLocalFiles(files: File[]) {
    if (files.length === 0) return;
    if (files.length > LOCAL_AUDIO_MAX_FILES) {
      setError(`Локально можно обработать не более ${LOCAL_AUDIO_MAX_FILES} файлов за один запуск.`);
      return;
    }
    const totalBytes = files.reduce((total, file) => total + file.size, 0);
    if (totalBytes <= 0 || totalBytes > LOCAL_AUDIO_MAX_INPUT_BYTES) {
      setError(`Общий размер локальных файлов не должен превышать ${formatBytes(LOCAL_AUDIO_MAX_INPUT_BYTES)}.`);
      return;
    }
    setError("");
    setProcessingPath("local");
    setSourceMode("local");
    setLocalFiles(files);
    setSelected([]);
    setEphemeral(new Set());
    setFormat("wav");
    setSaveToDrive(false);
    setLocalResults((current) => {
      current.forEach((result) => URL.revokeObjectURL(result.url));
      localResultUrls.current = [];
      return [];
    });
    setOperationMode("separate");
    returnToPreparation();
  }

  async function processLocally() {
    focusOperationError.current = true;
    if (localFiles.length === 0 || busy) return;
    const values = silenceValues();
    if (!values) return;
    setBusy(true);
    setError("");
    localAbort.current?.abort();
    const controller = new AbortController();
    localAbort.current = controller;
    try {
      const results = await processLocalAudioFiles(
        localFiles,
        {
          operationMode,
          channelMode: mono as "preserve" | "mixdown" | "left" | "right",
          silenceEnabled,
          silenceThresholdDb: values.threshold,
          silenceMinimumSeconds: values.minimum,
          silenceKeepSeconds: values.keep,
          title,
        },
        setLocalProgress,
        controller.signal,
      );
      localResultUrls.current.forEach((url) => URL.revokeObjectURL(url));
      const views = results.map((result, index) => ({ ...result, url: URL.createObjectURL(result.blob), originalFiles: operationMode === "concat" ? [...localFiles] : [localFiles[index]], processingOptions: { operationMode, channelMode: mono as "preserve" | "mixdown" | "left" | "right", silenceEnabled, silenceThresholdDb: values.threshold, silenceMinimumSeconds: values.minimum, silenceKeepSeconds: values.keep, title } }));
      localResultUrls.current = views.map((result) => result.url);
      setLocalResults(views);
    } catch (reason) {
      setError(localErrorLabel(reason));
    } finally {
      if (localAbort.current === controller) localAbort.current = null;
      setLocalProgress(null);
      setBusy(false);
    }
  }

  async function trimLocalResult(result: LocalResultView, value: { start_seconds: number; end_seconds: number | null; output_format: string }) {
    setBusy(true);
    const controller = new AbortController();
    localAbort.current = controller;
    try {
      const [trimmed] = await processLocalAudioFiles(result.originalFiles, { ...result.processingOptions, operationMode: "concat", trimStartSeconds: value.start_seconds, trimEndSeconds: value.end_seconds }, setLocalProgress, controller.signal);
      const url = URL.createObjectURL(trimmed.blob);
      localResultUrls.current = localResultUrls.current.map((old) => old === result.url ? url : old);
      URL.revokeObjectURL(result.url);
      setLocalResults((current) => current.map((old) => old.url === result.url ? { ...result, ...trimmed, filename: result.filename, url, trim: { output_format: "wav", trim_start_seconds: value.start_seconds, trim_end_seconds: value.end_seconds } } : old));
    } catch (reason) { throw new Error(localErrorLabel(reason), { cause: reason }); }
    finally { if (localAbort.current === controller) localAbort.current = null; setLocalProgress(null); setBusy(false); }
  }

  async function uploadLocalResult(result: LocalResultView) {
    const file = new File([result.blob], result.filename, {
      type: "audio/wav",
      lastModified: Date.now(),
    });
    await addLocalFiles([file]);
  }

  async function start(job: AudioJob) {
    setBusy(true); setError("");
    try {
      const updated = parseJob(await mutate(`/audio-preparations/${job.id}/start`, { method: "POST" }));
      setJobs((current) => current.map((item) => item.id === updated.id ? updated : item));
      openJobView(updated.id, "progress");
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось запустить обработку."); }
    finally { setBusy(false); }
  }

  async function cancel(job: AudioJob) {
    setBusy(true); setError("");
    try { const updated = parseJob(await mutate(`/audio-preparations/${job.id}/cancel`, { method: "POST" })); setJobs((current) => current.map((item) => item.id === updated.id ? updated : item)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось отменить обработку."); }
    finally { setBusy(false); }
  }

  async function recoverOutput(job: AudioJob) {
    setBusy(true); setError("");
    try { const updated = parseJob(await mutate(`/audio-preparations/${job.id}/recover-output`, { method: "POST" })); setJobs((current) => current.map((item) => item.id === updated.id ? updated : item)); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось восстановить готовый файл."); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    if (!jobView || jobView.kind === "progress") return;
    const controller = new AbortController();
    const id = jobView.jobId;
    void api(`/audio-preparations/${id}`, { cache: "no-store", signal: controller.signal }).then(value => {
      const fresh = parseJob(value);
      if (fresh.id === id && !controller.signal.aborted) {
        setJobs(current => current.map(job => job.id === id ? { ...job, inputs: fresh.inputs } : job));
      }
    }).catch(() => { /* Retain the existing card on transient failure. */ });
    return () => controller.abort();
  }, [jobView]);

  function openJobView(jobId: string, kind: AudioJobView["kind"]) {
    nextStepFocus.current = "heading";
    setJobView({ jobId, kind });
  }

  function closeJobView() {
    nextStepFocus.current = "heading";
    setJobView(null);
  }

  function openHistoryJob(job: AudioJob, trigger: HTMLElement, kind: "ready" | "recovery") {
    historyFocus.current = trigger;
    if (!jobs.some((candidate) => candidate.id === job.id)) {
      historyInspection.current.add(job.id);
      setJobs((current) => current.some((candidate) => candidate.id === job.id) ? current : [...current, job]);
    }
    openJobView(job.id, kind);
  }

  function showProgressDetails(job: AudioJob) {
    if (needsSourceRecovery(job)) {
      openJobView(job.id, "recovery");
    } else if (job.status === "completed" && job.output) {
      openJobView(job.id, "ready");
    } else {
      resultToFocus.current = job.id;
      nextStepFocus.current = "job-result";
      setJobView(null);
    }
  }

  function handoffBlocked(job: AudioJob) {
    return busy || pendingHandoff !== null || (!job.output?.source_id && !job.output?.google_drive_url &&
      (driveExportActive(job) || job.download_active || activeDownloads.has(job.id)));
  }

  function renderSourceRecovery(recoveryJob: AudioJob) {
    const savedRange = audioTrimRange(recoveryJob.options);
    const versionUnavailable = recoveryJob.error_code === "source_version_unavailable";
    return (
      <div className="audio-preparation-page audio-job-focus-page" data-audio-stage="source-recovery">
        <header className="workspace-heading">
          <h1 className="page-title" ref={stepHeading} tabIndex={-1}>Исходник недоступен</h1>
          <p>Параметры обработки сохранены. Проверьте доступ к исходной версии.</p>
        </header>
        <section className="card audio-preparation-card">
          <h2>Нужен доступный источник</h2>
          <div className="audio-source-recovery-notice">
            <p><strong>{versionUnavailable ? "Сохранённая версия недоступна" : "Запись не удалось открыть"}</strong></p>
            <p>Выберите доступный исходник, чтобы создать новую обработку.</p>
          </div>
          {recoveryJob.inputs.map(input => input.server_copy && <ServerCopy key={input.position} name={input.filename}
            state={input.server_copy} csrf={csrf} onCsrf={onCsrf} path={`/audio-preparations/${recoveryJob.id}/inputs/${input.position}`} />)}
          {savedRange && <dl className="audio-source-recovery-range">
            <dt>Сохранённые границы</dt>
            <dd>{savedRange}</dd>
          </dl>}
        </section>
        <footer className="workspace-action-bar audio-job-focus-actions audio-source-recovery-actions">
          <button type="button" className="secondary" onClick={() => {
            nextStepFocus.current = "results";
            setJobView(null);
          }}>К результатам</button>
          <button type="button" className="primary" disabled={busy} onClick={() => {
            setJobView(null);
            openSourceStep();
          }}>Выбрать источник</button>
        </footer>
      </div>
    );
  }


  const focusedJob = selectingInput || !jobView ? undefined : jobs.find((job) => job.id === jobView.jobId);
  const recoveryJob = jobView?.kind === "recovery" ? focusedJob : undefined;
  const progressJob = jobView?.kind === "progress" ? focusedJob : undefined;
  const readyJob = jobView?.kind === "ready" ? focusedJob : undefined;
  const readyFormat = readyJob ? readyAudioFormat(readyJob) : null;
  const readyRange = audioTrimRange(readyJob?.options);
  const readyDriveUrl = readyJob?.output?.google_drive_url;
  const readyHasDriveCopy = Boolean(readyDriveUrl && isSafeDisplayUrl(readyDriveUrl));
  const workJobs = workspaceView ? jobs.filter(job => !historyInspection.current.has(job.id) && !job.in_history) : jobs;
  async function moveAudio(id?: string) {
    if (busy || !projectId) return;
    setBusy(true);
    try {
      await mutate(id ? `/audio-preparations/${id}/dismiss` : `/projects/${projectId}/audio-preparations/dismiss-completed`, { method: "POST" });
      const page = await api<{ jobs: unknown[] }>(`/projects/${projectId}/audio-preparations?view=workspace`, { cache: "no-store" });
      setJobs(page.jobs.map(parseJob));
    } catch { setError("Не удалось подтвердить перенос. Обновите список задач."); }
    finally { setBusy(false); }
  }
  const displayedJobs = readyJob ? [readyJob] : workJobs;
  const showFocusedJob = Boolean(progressJob || recoveryJob);
  const progressHasDetails = progressJob && ["completed", "failed", "preview_ready"].includes(progressJob.status);
  const operationError = error && <div role="alert" tabIndex={-1} ref={errorAlert}><p className="error">{error}</p>{errorState.googleRecovery && <button type="button" onClick={() => window.dispatchEvent(new CustomEvent("studio:navigate-settings", { detail: { section: "connections" } }))}>Открыть настройки Google Drive</button>}</div>;
  return (
    <>
      {recoveryJob && renderSourceRecovery(recoveryJob)}
      {(recoveryJob || progressJob) && <JobStageHistory jobId={(recoveryJob ?? progressJob)!.id} kind="audio_preparation" />}
      {progressJob && <div className="audio-preparation-page audio-job-focus-page" data-audio-stage="progress">
        <header className="workspace-heading">
          <h1 className="page-title" ref={stepHeading} tabIndex={-1}>
            {audioProgressHeadings[progressJob.status] ?? "Аудио готовится"}
          </h1>
          <p>{needsPolling(progressJob) ? "Можно закрыть вкладку. Сервер продолжит обработку."
            : progressJob.status === "completed" ? "Сохраните файл или используйте его для транскрибации."
              : progressJob.title}</p>
        </header>
        {operationError}
        <section className="card audio-preparation-card audio-job-focus-progress">
          <h2>Прогресс</h2>
          <div className="audio-job-progress-label">
            <span>{preparationProgressLabel(progressJob)}</span>
            <span className="audio-job-progress-value">{progressJob.progress.percent}%</span>
          </div>
          <progress aria-label="Прогресс подготовки аудио" max={100} value={progressJob.progress.percent} />
          <WorkProgressDetail value={progressJob.progress.work} compact />
          {needsPolling(progressJob) && progressFailures.has(progressJob.id) &&
            <p className="notice" role="status">Прогресс временно недоступен. Studio повторит запрос.</p>}
          {progressJob.cancel_requested && !terminal.has(progressJob.status) &&
            <p className="notice" role="status">Отмена запрошена.</p>}
          {progressJob.status === "failed" && <p className="error" role="status">{errorLabel(progressJob.error_code)}</p>}
          {(progressJob.status === "queued" || progressJob.status === "processing") && <dl className="audio-job-progress-steps">
            <div><dt>Проверка исходников</dt><dd>{progressJob.preview ? "Завершена" : "Ожидает"}</dd></div>
            <div><dt>Подготовка результата</dt><dd>{progressJob.progress.stage === "processing" ? "Выполняется" : "Ожидает"}</dd></div>
          </dl>}
        </section>
        <footer className="workspace-action-bar audio-job-focus-actions">
          <button type="button" className="secondary" onClick={closeJobView}>К подготовке</button>
          {(!pollingStopped.has(progressJob.status) || driveExportActive(progressJob)) &&
            <button type="button" className="secondary" onClick={() => void cancel(progressJob)}
              disabled={busy || progressJob.cancel_requested}>Отменить работу</button>}
          <button type="button" className="primary" disabled={!progressHasDetails} onClick={() => showProgressDetails(progressJob)}>
            {progressJob.status === "preview_ready" ? "Посмотреть параметры"
              : progressJob.status === "failed" ? "Посмотреть причину" : "Посмотреть результат"}
          </button>
        </footer>
      </div>}

      <div className={readyJob ? "audio-preparation-page audio-job-focus-page" : "audio-preparation-page"}
        hidden={showFocusedJob} data-audio-stage={readyJob ? "ready" : selectingInput ? "sources" : "setup"}>
      <header className="workspace-heading">
        <h1 className="page-title" ref={showFocusedJob ? null : stepHeading} tabIndex={-1}>
          {readyJob ? "Аудио готово" : directDrive ? "В Google Drive без обработки" : "Подготовка аудио"}
        </h1>
        <p>
          {readyJob ? "Сохраните файл или используйте его для транскрибации."
            : directDrive ? "Сохраните исходные файлы без преобразования."
            : "Соедините или обрежьте записи перед расшифровкой. Готовое аудио можно сохранить отдельно."}
        </p>
      </header>
      {draftRestored && !selectingInput && !readyJob && <p role="status" className="notice">Параметры черновика восстановлены. Файлы с устройства при необходимости выберите заново.</p>}
      {!showFocusedJob && operationError}
      {directDrive && (project
        ? <DirectDriveUploadPanel projectId={project.id} csrf={csrf} onCsrf={onCsrf} />
        : <p className="notice">Подготавливаем рабочую область…</p>)}
      <section className="card audio-preparation-card audio-input-card" hidden={selectingInput || !!readyJob} ref={inputSection} tabIndex={-1}>
        <h2>Исходные файлы</h2>
        <>        {processingPath === "studio" && !busy && unavailableSelected.length > 0 && <div className="notice" role="status"><p>Недоступных файлов в восстановленном плане: {unavailableSelected.length}. Они удалены, просрочены или ещё не готовы. Выберите замену или уберите их из плана.</p><button type="button" className="secondary" onClick={() => {setSelected(current => current.filter(id => usable.some(source => source.id === id)));inputSection.current?.focus();}}>Убрать недоступные файлы из плана</button></div>}
        {planCount > 0 && <p className="notice">Выбрано файлов: {planCount} · {processingPath === "local" ? "обработка на устройстве" : "обработка через Studio"}</p>}
        {planCount > 1 && <SelectionField label="Режим" value={operationMode} disabled={busy}
          options={[
            { value: "separate", label: "Обработать каждый отдельно" },
            { value: "concat", label: "Склеить в указанном порядке" },
          ]}
          onChange={(value) => setOperationMode(value === "concat" ? "concat" : "separate")} />}
        {processingPath === "studio" && selected.length > 0 && <div className="audio-selection-plan">
          <h3>{operationMode === "concat" && selected.length > 1 ? "Порядок склейки" : "План результатов"}</h3>
          <ol className="audio-order-list">
            {orderedSelected.map((id, index) => {
              const source = sources.find((candidate) => candidate.id === id);
              return <li key={id}>
                <span className="audio-order-index" aria-hidden="true">{index + 1}</span>
                <span><strong>{source?.original_filename || "Недоступный файл"}</strong><small>{sourceCreatedLabel(source)} · {source?.source_type === "google_drive" ? "Google Drive" : source?.source_type === "yandex_disk" ? "Яндекс Диск" : "Studio"}{source?.size_bytes ? ` · ${formatBytes(source.size_bytes)}` : ""}</small></span>
                {operationMode === "concat" && selected.length > 1 && <span className="audio-order-controls"><button type="button" aria-label={`Переместить файл ${index + 1} выше`} onClick={() => move(index, -1)} disabled={index === 0}>↑</button><button type="button" aria-label={`Переместить файл ${index + 1} ниже`} onClick={() => move(index, 1)} disabled={index === selected.length - 1}>↓</button></span>}
              </li>;
            })}
          </ol>
          <p className="notice">{operationMode === "concat" && selected.length > 1 ? `Будут склеены ${selected.length} файла в порядке 1 → ${selected.length}.` : `Будет создано результатов: ${selected.length}.`}</p>
          {operationMode === "concat" && orderedSelected.some((id) => !sources.find((source) => source.id === id)?.source_created_at) && <p className="warning">Для части файлов дата создания не определена. Проверьте порядок вручную: название файла не используется как источник времени.</p>}
        </div>}
        {processingPath === "local" && localFiles.length > 0 && <div className="audio-selection-plan">
          <h3>{operationMode === "concat" && localFiles.length > 1 ? "Порядок склейки" : "План результатов"}</h3>
          <ol className="audio-order-list">
            {localFiles.map((file, index) => <li key={`${file.name}:${file.size}:${file.lastModified}:${index}`}>
              <span className="audio-order-index" aria-hidden="true">{index + 1}</span>
              <span><strong>{file.name}</strong><small>Файл остаётся на устройстве · {formatBytes(file.size)} · дата создания не передаётся браузером</small></span>
              {operationMode === "concat" && localFiles.length > 1 && <span className="audio-order-controls"><button type="button" aria-label={`Переместить локальный файл ${index + 1} выше`} onClick={() => move(index, -1)} disabled={index === 0}>↑</button><button type="button" aria-label={`Переместить локальный файл ${index + 1} ниже`} onClick={() => move(index, 1)} disabled={index === localFiles.length - 1}>↓</button></span>}
            </li>)}
          </ol>
          <p className="notice">{operationMode === "concat" && localFiles.length > 1 ? `Будут локально склеены ${localFiles.length} файла в порядке 1 → ${localFiles.length}.` : `Будет создано локальных WAV-файлов: ${localFiles.length}.`}</p>
          <p className="warning">Браузер не предоставляет надёжную дату создания локального файла. Порядок сохраняется ровно как выбран и может быть изменён вручную.</p>
        </div>}</>
        <div className="audio-source-intake">
          <p id="audio-input-methods">Добавить файлы</p>
          <div className="audio-source-methods" role="group" aria-labelledby="audio-input-methods">
            <button type="button" className="secondary" ref={openSourcesButton} disabled={busy}
              aria-expanded={deviceSourceStep !== null} aria-controls="audio-device-sources"
              onClick={() => fileInput.current?.click()}>
              С устройства
            </button>
            <button type="button" className="secondary" disabled={busy || !project}
              aria-describedby="audio-method-drive-caption" onClick={() => void addFromDrive()}>Google Drive</button>
            <button type="button" className="secondary" disabled={busy || !project}
              aria-describedby="audio-method-yandex-caption" onClick={() => void addFromYandex()}>Яндекс Диск</button>
            <button type="button" className="secondary" disabled={busy || !project} aria-haspopup="dialog"
              onClick={() => setSavedSourceDraft(selected)}>Из файлов Studio</button>
          </div>
          <span id="audio-method-drive-caption" className="visually-hidden">{sourceConnections.google}</span>
          <span id="audio-method-yandex-caption" className="visually-hidden">{sourceConnections.yandex}</span>
          <input aria-label="Выбрать файлы с устройства" ref={fileInput}
            hidden type="file" multiple accept="audio/*,video/*,.ogg"
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              if (files.length === 0) return;
              setError("");
              if (failedSelection.current !== selectionKey(files)) {
                setAutoDelete(true);
                setAudioRetentionDays(7);
              }
              failedSelection.current = null;
              setDeviceSelection({ files, step: "choose" });
            }} />
          <div id="audio-device-sources" hidden={!deviceSelection}>
            {deviceSelection && <div className="audio-source-mode-panel"
              onKeyDown={(event) => {
                if (event.key !== "Escape" || busy) return;
                event.preventDefault();
                if (deviceSelection.step === "studio") setDeviceSelection({ ...deviceSelection, step: "choose" });
                else closeDeviceSources();
              }}>
              <p tabIndex={-1} ref={deviceSourceHeading}>Где обработать файлы?</p>
              <p className="muted">Выбрано файлов: {deviceSelection.files.length}</p>
              {deviceSelection.step === "choose" ? <>
                <div className="audio-source-options">
                  <button type="button" disabled={busy} onClick={() => chooseLocalFiles(deviceSelection.files)}>
                    Обработать на устройстве<small>Файлы остаются в браузере</small>
                  </button>
                  <button type="button" disabled={busy || !project} onClick={() => { setError(""); setDeviceSelection({ ...deviceSelection, step: "studio" }); }}>
                    Обработать в Studio<small>Вы выберете срок хранения перед загрузкой</small>
                  </button>
                </div>
                <div className="actions"><button type="button" className="secondary" disabled={busy} onClick={closeDeviceSources}>Отмена</button></div>
              </> : <>
                <RetentionControl audio legacy={!supportsCleanup} auto={supportsCleanup && autoDelete} setAuto={setAutoDelete} days={audioRetentionDays}
                  setDays={setAudioRetentionDays} disabled={busy} focusRef={audioRetentionSelect} />
                <div className="actions">
                  <button type="button" className="secondary" disabled={busy}
                    onClick={() => setDeviceSelection({ ...deviceSelection, step: "choose" })}>Назад</button>
                  <button type="button" className="primary" disabled={busy || !project}
                    onClick={() => void addLocalFiles(deviceSelection.files)}>Загрузить в Studio</button>
                </div>
                {uploadProgress && <div className="upload-progress" aria-live="polite">
                  <p><strong>Файл {uploadProgress.fileIndex} из {uploadProgress.fileCount}:</strong> {uploadProgress.filename}</p>
                  <progress aria-label="Общий прогресс загрузки в Studio" max="100" value={uploadProgress.aggregatePercent}>{uploadProgress.aggregatePercent}%</progress>
                  <small>{uploadProgress.percent}% текущего файла · {formatBytes(uploadProgress.loadedBytes)} из {formatBytes(uploadProgress.totalBytes)} · всего {uploadProgress.aggregatePercent}%</small>
                </div>}
              </>}
            </div>}
          </div>
          <div className="audio-input-actions">
            <button type="button" className="secondary" disabled={busy} onClick={openUnprocessedDriveUpload}>
              Копировать файлы в Google Drive
            </button>
          </div>
        </div>
      </section>
      {active && !selectingInput && !readyJob && savedSourceDraft && createPortal(
        <dialog ref={savedSources} className="selection-dialog audio-studio-files-dialog" aria-labelledby="audio-studio-files-title"
          aria-describedby="audio-studio-files-description" data-studio-scroll-lock-allow
          onCancel={(event) => { event.preventDefault(); setSavedSourceDraft(null); }}
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            setSavedSourceDraft(null);
          }}>
          <h2 id="audio-studio-files-title" tabIndex={-1}>Файлы в Studio</h2>
          <p id="audio-studio-files-description">Здесь файлы, которые уже есть в проекте.</p>
          <div className="audio-studio-files-list">
            {usable.length === 0 && <p className="notice">Сохранённых файлов пока нет.</p>}
            {usable.map((source) => <label key={source.id} className="audio-source-choice">
              <input type="checkbox" checked={savedSourceDraft.includes(source.id)} onChange={() =>
                setSavedSourceDraft((current) => current?.includes(source.id)
                  ? current.filter((id) => id !== source.id)
                  : [...(current ?? []), source.id])} />
              <span>{source.original_filename}<small>{source.source_type === "google_drive" ? "Google Drive"
                : source.source_type === "yandex_disk" ? "Яндекс Диск"
                  : source.expires_at ? `Временная копия · хранится до ${new Date(source.expires_at).toLocaleString("ru-RU")}`
                    : "Временная копия · срок хранения не определён"}</small></span>
            </label>)}
          </div>
          <div className="actions">
            <button type="button" className="secondary" onClick={() => setSavedSourceDraft(null)}>Отмена</button>
            <button type="button" className="primary" disabled={savedSourceDraft.length === 0 && selected.length === 0}
              onClick={applySavedSources}>{savedSourceDraft.length > 1 ? "Добавить файлы"
                : savedSourceDraft.length === 1 ? "Добавить файл" : "Применить выбор"}</button>
          </div>
        </dialog>,
        document.body,
      )}
      <section className="card audio-preparation-card audio-parameters-card" hidden={selectingInput || !!readyJob}>
        <h2>Подготовка</h2>
        <div className="audio-settings-grid">
          <SelectionField label="Пресет" value={preset} disabled={busy} options={[
            { value: "processing_only", label: "Без пресета" },
            { value: "lecture", label: "Лекция" },
            { value: "call", label: "Созвон" },
          ]} onChange={(value) => applyPreset(value as keyof typeof presetDefaults)} />
          <div className="audio-choice-column">
            <SelectionField label="Формат результата" title="Формат" value={format} disabled={busy || processingPath === "local"}
              options={[
                { value: "copy", label: "Сохранить исходный формат" },
                { value: "wav", label: "WAV" },
                { value: "flac", label: "FLAC" },
              ]} onChange={applyFormat} />
            {processingPath === "local" && <small>Обработка на устройстве создаёт WAV. Другие варианты доступны при обработке через Studio.</small>}
            {processingPath === "studio" && format === "flac" && <><small>FLAC сохраняет исходную частоту дискретизации без потерь качества.</small><details className="technical-details"><summary>Технические сведения о FLAC</summary><small>FLAC создаётся в 16-bit PCM без lossy-сжатия.</small></details></>}
          </div>
          <SelectionField label="Каналы" value={mono} disabled={busy} options={[
            { value: "preserve", label: "Сохранить каналы" },
            { value: "mixdown", label: "Смешать в моно" },
            { value: "left", label: "Только левый канал" },
            { value: "right", label: "Только правый канал" },
          ]} onChange={applyMono} />
          <label>
            Название результата
            <input
              value={title}
              maxLength={160}
              placeholder="Имя исходного файла"
              onChange={(e) => setTitle(e.target.value)}
            />
            <small>Необязательно. Если оставить поле пустым, используется имя исходного файла.</small>
          </label>
          <label>Как назвать файл<select value={namingStyle} onChange={(e) => setNamingStyle(e.target.value as AudioNamingStyle)}>
            <option value="title">Только название</option><option value="date">Дата и название</option><option value="dateTime">Дата, время и название</option>
          </select></label>
        </div>
        {planCount > 0 && <p className="muted">Пример имени{planCount > 1 && operationMode === "separate" ? " первого результата" : ""}: {namingPreview}{processingPath === "local" ? ".wav" : format === "copy" ? " (исходное расширение)" : `.${format}`}</p>}
        {namingStyle !== "title" && <p className="muted">Дата и время берутся только из известных данных исходника, в UTC. Если дата неизвестна, в имени останется только название. {processingPath === "local" && "Браузер не сообщает дату создания локального файла."}</p>}
        {format !== "copy" && <p className="muted">Для изменения каналов или пауз файл будет перекодирован в выбранный формат.</p>}
        <label className="audio-source-choice"><input type="checkbox" checked={silenceEnabled} onChange={(e) => applySilence(e.target.checked)} /><span>Уменьшить длинные паузы в аудио или видео</span></label>
        {silenceEnabled && <details ref={silenceDetailsRef} className="audio-advanced-settings"><summary>Дополнительные настройки пауз</summary><div className="audio-settings-grid"><label>Что считать тишиной, dB<input ref={thresholdInput} type="text" inputMode="text" value={threshold} aria-invalid={silenceError?.field === "threshold"} aria-describedby={silenceError?.field === "threshold" ? "audio-threshold-error" : undefined} onChange={(e) => { setThreshold(e.target.value.replaceAll(".", ",")); setSilenceError(null); }} /><small>Порог от −60 до −10 dB.</small>{silenceError?.field === "threshold" && <small id="audio-threshold-error" className="error" role="alert">{silenceError.message}</small>}</label><label>Минимальная пауза, сек<input ref={minimumInput} type="text" inputMode="decimal" value={minimum} aria-invalid={silenceError?.field === "minimum"} aria-describedby={silenceError?.field === "minimum" ? "audio-minimum-error" : undefined} onChange={(e) => { setMinimum(e.target.value.replaceAll(".", ",")); setSilenceError(null); }} />{silenceError?.field === "minimum" && <small id="audio-minimum-error" className="error" role="alert">{silenceError.message}</small>}</label><label>Сколько паузы оставить, сек<input ref={keepInput} type="text" inputMode="decimal" value={keep} aria-invalid={silenceError?.field === "keep"} aria-describedby={silenceError?.field === "keep" ? "audio-keep-error" : undefined} onChange={(e) => { setKeep(e.target.value.replaceAll(".", ",")); setSilenceError(null); }} />{silenceError?.field === "keep" && <small id="audio-keep-error" className="error" role="alert">{silenceError.message}</small>}</label></div></details>}
        {processingPath === "studio" ? <fieldset className="audio-drive-save"><legend>Сохранение</legend><label><input type="checkbox" checked={saveToDrive} onChange={(e) => setSaveToDrive(e.target.checked)} /> Автоматически сохранить копию в Google Drive</label>{saveToDrive && <div className="actions"><button type="button" onClick={chooseOutputFolder} disabled={busy}>Выбрать папку</button>{driveFolder && <span className="cloud-destination-path">{driveFolder.path || driveFolder.name}</span>}</div>}<small>Скачать результат и передать его в транскрибацию можно будет после обработки независимо от этой настройки.</small></fieldset> : <p className="notice">Исходные файлы не отправляются в Studio. В браузере поддерживается несжатый WAV с одним или двумя каналами. Результат останется в браузере до закрытия или перезагрузки вкладки. После обработки его можно скачать либо явно загрузить в Studio для Google Drive или транскрибации.</p>}
        {localProgress && <div className="upload-progress" aria-live="polite"><p><strong>{localProgress.stage === "decoding" ? "Декодируем" : localProgress.stage === "processing" ? "Обрабатываем" : localProgress.stage === "encoding" ? "Создаём WAV" : "Читаем файл"}</strong>{localProgress.filename ? `: ${localProgress.filename}` : ""}</p><progress aria-label="Прогресс локальной обработки" max="100" value={localProgress.percent}>{localProgress.percent}%</progress><small>{localProgress.percent}% · исходные файлы не отправляются в сеть</small><button type="button" onClick={() => localAbort.current?.abort()}>Отменить локальную обработку</button></div>}

      </section>
      {localResults.length > 0 && <section className="card audio-preparation-card" hidden={selectingInput || !!readyJob} aria-live="polite"><h2>Локальные результаты</h2>{localResults.map((result, index) => <article className="audio-job-result" key={result.url}><h3>{localResults.length > 1 ? `Результат ${index + 1}: ${result.filename}` : result.filename}</h3><p>Исходно: {duration(result.inputDurationSeconds)} · результат: {duration(result.outputDurationSeconds)}</p><AudioTrimEditor local duration={result.inputDurationSeconds} visual={result.visual} options={result.trim ?? { output_format: "wav" }} disabled={busy} onDirtyChange={(dirty) => setDirtyTrims((current) => { const next = new Set(current); if (dirty) next.add(result.url); else next.delete(result.url); return next; })} onSave={(value) => trimLocalResult(result, value)} /><audio controls preload="none" aria-label={`Прослушать ${result.filename}`} src={result.url} /><div className="actions"><a className="button-like primary" href={dirtyTrims.has(result.url) || busy ? undefined : result.url} aria-disabled={dirtyTrims.has(result.url) || busy} download={result.filename}>Скачать файл</a><button type="button" onClick={() => void uploadLocalResult(result)} disabled={busy || dirtyTrims.has(result.url)}>Загрузить в Studio для Drive или транскрибации</button></div></article>)}</section>}
      {(displayedJobs.length > 0 || workspaceView) && <div className={readyJob ? "audio-ready-grid" : undefined} hidden={selectingInput}>
        <section className="card audio-preparation-card" aria-live="polite" tabIndex={-1} ref={resultsSection}>
          {!readyJob && <><h2>Результаты и прогресс</h2>
            {workspaceView && <button type="button" aria-controls="audio-current" aria-expanded={expanded}
              onClick={toggleCurrent}>{expanded ? "Свернуть задачи" : "Показать задачи"} ({workJobs.length})</button>}</>}
          <div id="audio-current" hidden={workspaceView && !expanded && !readyJob}>
          {supportsCleanup && workspaceView && !readyJob && workJobs.some(job => job.status === "completed") &&
            <button type="button" disabled={busy} onClick={() => void moveAudio()}>Перенести все успешные в историю</button>}
          {displayedJobs.map((job, index) => {
            const isReadyView = readyJob?.id === job.id;
            const output = job.output;
            const downloading = job.download_active || activeDownloads.has(job.id);
            const exporting = driveExportActive(job);
            const copyIncompatible = job.options?.output_format === "copy" && job.preview?.copy_compatible === false;
            const canHandoff = canHandoffAudio(job);
            const canSave = canExportAudio(job) && !output?.google_drive_url;
            const needsRecovery = needsSourceRecovery(job);
            const driveUrl = output?.google_drive_url;
            const safeDriveUrl = driveUrl && isSafeDisplayUrl(driveUrl) ? driveUrl : null;
            return <article className="audio-job-result" key={job.id} hidden={!!readyJob && !isReadyView}
              id={"audio-preparation-result-" + job.id} tabIndex={-1}>
              {isReadyView ? <>
                <h2>Результат</h2>
                <div className="audio-ready-summary">
                  <strong>{output?.filename ?? job.title}</strong>
                  <p>{[readyFormat, output?.duration_seconds != null ? duration(output.duration_seconds) : null]
                    .filter(Boolean).join(" · ") || "Подготовленная запись готова"}</p>
                </div>
                {readyRange && <dl className="audio-source-recovery-range">
                  <dt>Исходная шкала</dt><dd>{readyRange}</dd>
                </dl>}
              </> : <>
                <h3>{displayedJobs.length > 1 ? `Результат ${index + 1}: ${job.title}` : job.title}</h3>
                <p><strong>{stageLabel(job.progress.stage)}</strong> · {job.progress.percent}%</p>
                <progress max="100" value={job.progress.percent}>{job.progress.percent}%</progress>
                <WorkProgressDetail value={job.progress.work} />
                {needsPolling(job) && progressFailures.has(job.id) &&
                  <p className="notice">Прогресс временно недоступен. Studio повторит запрос.</p>}
                {job.preview && <p>Исходно: {duration(job.preview.input_duration_seconds)} · ожидаемый результат: {duration(job.preview.estimated_output_duration_seconds)}
                  {copyIncompatible && " · требуется WAV или FLAC для объединения этих файлов"}</p>}
                {job.preview && job.status !== "preview_ready" && <AudioWaveform visual={job.preview.visual}
                  before={job.preview.input_duration_seconds} after={job.preview.estimated_output_duration_seconds} />}
              </>}
              <JobStageHistory jobId={job.id} kind="audio_preparation" />
              {job.status === "preview_ready" && <>
                <AudioResultDownload key="preview" preview jobId={job.id} csrf={csrf} onCsrf={onCsrf}
                  initialActive={job.download_active} onActiveChange={onDownloadActiveChange} />
                <AudioTrimEditor key={`${job.id}:${JSON.stringify(job.options)}`}
                  duration={job.preview?.input_duration_seconds ?? 0} visual={job.preview?.visual} options={job.options ?? {}}
                  disabled={busy || !!downloading}
                  onDirtyChange={(dirty) => setDirtyTrims((current) => {
                    const next = new Set(current);
                    if (dirty) next.add(job.id); else next.delete(job.id);
                    return next;
                  })}
                  onSave={async (value) => {
                    setBusy(true);
                    try {
                      const updated = parseJob(await mutate(`/audio-preparations/${job.id}/trim`, {
                        method: "PATCH", body: JSON.stringify(value),
                      }));
                      setJobs((current) => current.map((item) => item.id === updated.id ? updated : item));
                    } finally { setBusy(false); }
                  }} />
                <button className="primary" type="button" onClick={() => void start(job)}
                  disabled={busy || dirtyTrims.has(job.id) || downloading || copyIncompatible}>Запустить обработку</button>
              </>}
              {(!terminal.has(job.status) || exporting) &&
                <button type="button" onClick={() => void cancel(job)} disabled={busy || job.cancel_requested}>Отменить</button>}
              {job.recoverable_output && <button type="button" onClick={() => void recoverOutput(job)} disabled={busy}>Восстановить готовый файл</button>}
              {job.status === "completed" && <div className="actions">
                {output?.download_ready && (output.regeneration_required
                  ? <AudioResultDownload managed={supportsCleanup} filename={output.filename} jobId={job.id} csrf={csrf} onCsrf={onCsrf} initialActive={job.download_active}
                    onActiveChange={onDownloadActiveChange} />
                  : <a className="button-like primary" href={`/api/audio-preparations/${job.id}/download`}>
                    {isReadyView && readyFormat ? `Скачать ${readyFormat}` : "Скачать файл"}</a>)}
                {!isReadyView && canHandoff && <button className="primary" type="button" disabled={handoffBlocked(job)}
                  onClick={() => void useOutput(job, "transcribe")}>Расшифровать аудио</button>}
                {canSave && <button type="button" onClick={() => void saveResultToDrive(job)} disabled={busy || exporting || downloading}>
                  {exporting ? "Сохраняем в Google Drive…" : job.output_folder ? "Повторить сохранение в Google Drive" : "Сохранить в Google Drive"}
                </button>}
                {safeDriveUrl && !output?.download_ready &&
                  <a className="button-like primary" href={safeDriveUrl} target="_blank" rel="noreferrer">Открыть в Google Drive</a>}
                {canHandoff && <ActionMenu label={`Другие действия: ${job.title}`} disabled={busy || pendingHandoff !== null} items={[
                  { id: "reuse", label: "Использовать в новой обработке",
                    disabled: (exporting || downloading) && !output?.source_id && !driveUrl,
                    onSelect: () => { void useOutput(job, "reuse"); } },
                  ...(safeDriveUrl && output?.download_ready ? [{ id: "drive", label: "Открыть в Google Drive", href: safeDriveUrl }] : []),
                ]} />}
              </div>}
              {job.progress.stage === "google_drive_export_failed" && <p className="error">{
                job.error_code === "output_copy_changed" ? errorLabel(job.error_code)
                  : job.error_code === "source_unavailable" ? "Готовый файл недоступен для сохранения. Проверьте срок хранения файла или повторите позже."
                    : "Сохранение не подтверждено. Проверьте подключение Google Drive и повторите: Studio проверит существующую копию перед загрузкой. Готовый файл можно скачать."
              }</p>}
              {job.status === "completed" && downloading &&
                <p className="muted">Скачайте файл или закройте скачивание, чтобы начать сохранение в Google Drive.</p>}
              {job.status === "completed" && safeDriveUrl && output?.download_ready && <p className="notice" role="status">
                Копия результата сохранена в Google Drive. <a href={safeDriveUrl} target="_blank" rel="noreferrer">Открыть копию в Google Drive</a>
              </p>}
              {job.output_folder && output && <p className="muted">Папка копии: {job.output_folder.name}</p>}
              {!isReadyView && output?.regeneration_required && <p className="muted">Для скачивания и сохранения файл собирается из исходников по сохранённым параметрам. Доступен, пока исходники хранятся в Studio или доступны в Google Drive. Повторное использование передаёт копию из Google Drive; если её нет, выберите папку для сохранения.</p>}
              {pendingHandoff?.jobId === job.id && <p role="status">Сохраняем копию в Google Drive для передачи результата…</p>}
              {!isReadyView && output && !output.download_ready && (safeDriveUrl
                ? <p className="notice">Копия результата сохранена в Google Drive. Откройте её или используйте для транскрибации. Исходники недоступны для повторной сборки.</p>
                : <p className="error">Исходники больше недоступны. Добавьте файлы заново, чтобы собрать результат.</p>)}
              {job.status === "failed" && <div className="audio-recovery" role="alert">
                <p className="error">{errorLabel(job.error_code)}</p>
                <p>Исходные файлы: {job.inputs.map((input) => input.filename).join(", ") || "выбранные записи"}. Если файлов несколько, точный повреждённый файл не установлен: проверьте их по отдельности.</p>
                {!needsRecovery && <button type="button" disabled={busy} onClick={chooseDifferentSource}>Выбрать другой файл</button>}
              </div>}
              {!pollingStopped.has(job.status) && <div className="actions">
                <button type="button" className="secondary" disabled={busy} aria-label={`Открыть прогресс: ${job.title}`}
                  onClick={() => openJobView(job.id, "progress")}>Открыть прогресс</button>
              </div>}
              {needsRecovery && <div className="actions">
                <button type="button" className="secondary" disabled={busy} aria-label={`Проверить исходник: ${job.title}`}
                  onClick={() => openJobView(job.id, "recovery")}>Проверить исходник</button>
              </div>}
              {job.inputs?.map(input => input.server_copy && <ServerCopy key={input.position} name={input.filename}
                state={input.server_copy} csrf={csrf} onCsrf={onCsrf} path={`/audio-preparations/${job.id}/inputs/${input.position}`} />)}
              {!readyJob && job.status === "completed" && output && !needsRecovery && <div className="actions">
                <button type="button" className="secondary" disabled={busy} aria-label={`Открыть результат: ${job.title}`}
                  onClick={() => openJobView(job.id, "ready")}>Открыть результат</button>
              </div>}
              {supportsCleanup && workspaceView && !readyJob && job.status === "completed" && !exporting && !downloading &&
                <button type="button" disabled={busy} onClick={() => void moveAudio(job.id)}>Перенести в историю</button>}
            </article>;
          })}
          </div>
        </section>
      {readyJob && <section className="card audio-preparation-card audio-ready-storage">
        <h2>Где хранится файл</h2>
        {readyHasDriveCopy && !readyJob.output?.download_ready ? <p>Результат доступен в Google Drive.</p>
          : readyJob.output?.regeneration_required ? <p>Studio собирает файл при скачивании из сохранённых версий исходников. При изменении или истечении срока хранения потребуется выбрать доступную запись.</p>
            : <p>Файл хранится в Studio до окончания срока хранения.</p>}
        {readyHasDriveCopy && readyJob.output?.download_ready && <p>Копия результата сохранена в Google Drive.</p>}
        {readyJob.output?.regeneration_required && !canExportAudio(readyJob) &&
          <button type="button" className="secondary" onClick={() => openJobView(readyJob.id, "recovery")}>Проверить исходник</button>}
      </section>}
      </div>}
      <section className="card audio-preparation-card" hidden={selectingInput || Boolean(readyJob)}>
        <h2>История подготовки аудио</h2>
        <p>За 30 дней после завершения. Срок хранения файлов зависит от места сохранения.</p>
        <button id="audio-preparation-history-toggle" className="secondary" type="button"
          aria-expanded={historyExpanded} aria-controls="audio-preparation-history-content" onClick={toggleHistory}>
          {historyExpanded ? "Скрыть историю" : "Показать историю"}
        </button>
        <div id="audio-preparation-history-content" hidden={!historyExpanded}>
          {historyExpanded && <>
            {!history.loaded && history.loading && <p role="status">Загружаем историю…</p>}
            {!history.loaded && history.error && <>
              <p role="alert" className="error">{history.error}</p>
              <button type="button" className="secondary" onClick={() => void loadHistory(null)}>Повторить загрузку</button>
            </>}
            {history.loaded && history.jobs.length === 0 && <p role="status">В истории пока нет записей.</p>}
            {history.jobs.length > 0 && <>
              <ul className="audio-history-list" id="audio-preparation-history-list" tabIndex={-1}
                aria-label="Завершённые задачи подготовки аудио">
                {history.jobs.map((row) => {
                  const job = jobs.find((current) => current.id === row.id) ?? row;
                  const recovery = needsSourceRecovery(job);
                  const details = recovery ? "recovery" : job.status === "completed" && job.output ? "ready" : null;
                  const completedAt = job.finished_at ? new Date(job.finished_at) : null;
                  return <li className="audio-job-result" key={job.id}>
                    <strong>{job.title}</strong>
                    <p>{stageLabel(job.progress.stage)}
                      {completedAt && !Number.isNaN(completedAt.getTime()) && <> · <time dateTime={job.finished_at ?? undefined}>
                        {new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" }).format(completedAt)}
                      </time></>}
                    </p>
                    {job.status === "failed" && <p>{errorLabel(job.error_code)}</p>}
                    {details && <button type="button" className="secondary"
                      onClick={(event) => openHistoryJob(job, event.currentTarget, details)}>
                      {details === "recovery" ? "Проверить исходник" : "Открыть результат"}
                    </button>}
                  </li>;
                })}
              </ul>
              <CollectionPagination count={history.jobs.length} hasMore={Boolean(history.nextCursor)}
                loading={history.loading} failure={history.error} targetId="audio-preparation-history-list"
                label="Загрузить ещё" retryLabel={history.restart ? "Обновить историю" : undefined}
                onLoad={() => void loadHistory(history.restart ? null : history.nextCursor)} />
            </>}
          </>}
        </div>
      </section>
      {readyJob ? (
        <footer className="workspace-action-bar audio-job-focus-actions">
          <button type="button" className="secondary" onClick={closeJobView}>К подготовке</button>
          {canHandoffAudio(readyJob) && <button type="button" className="primary" disabled={handoffBlocked(readyJob)}
            onClick={() => void useOutput(readyJob, "transcribe")}>Расшифровать аудио</button>}
        </footer>
      ) : selectingInput ? (
        <footer className="workspace-action-bar">
          <button type="button" disabled={busy} onClick={returnToPreparation}>К подготовке</button>
        </footer>
      ) : (
        <footer className="workspace-action-bar">
          <button
            className="primary"
            type="button"
            disabled={busy || planCount === 0 || (processingPath === "studio" && (unavailableSelected.length > 0 || (saveToDrive && !driveFolder)))}
            onClick={() => processingPath === "local" ? void processLocally() : void createPreview()}
          >
            {processingPath === "local" ? "Обработать на устройстве" : "Проверить файлы и рассчитать"}
          </button>
        </footer>
      )}
      </div>
    </>
  );
}
