import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, api, mutateWithCsrfRetry } from "./apiClient";
import { RealtimeSessionHistory } from "./RealtimeSessionHistory";
import { SelectionField } from "./SelectionField";
import { formatMediaTimestamp } from "./formatters";
import {
  requestCredentialCollection,
  type Credential,
} from "./credentialContracts";
import {
  cancelLatestRequests,
  settleLatestRequest,
} from "./latestRequest";
import {
  RealtimeSessionController,
  type RealtimeSessionStatus,
} from "./realtimeSession";
import type { TranscriptionLanguageMode } from "./jobModel";
import {
  JOB_MUTATION_TIMEOUT_REASON,
  runBoundedRequest,
} from "./jobMutationRequest";
import {
  REALTIME_PARTIAL_CHECKPOINT_DEBOUNCE_MS,
  deleteLocalRealtimeDraft,
  loadLocalRealtimeDraft,
  makeRealtimeDraft,
  newestRealtimeDraft,
  newRealtimeClientSessionId,
  parseLatestRealtimeDraftResponse,
  realtimeDraftDownloadText,
  realtimeTranscriptText,
  saveLocalRealtimeDraft,
  type RealtimeDraft,
} from "./realtimeDrafts";
import {
  REALTIME_CAPTION_READY,
  realtimeCaptionChannel,
  deliverRealtimeConsumer,
  makeRealtimeCaptionMessage,
} from "./realtimeConsumers";
import {
  requestSttProviderCatalog,
  type SttProviderCapability,
} from "./sttContracts";
import {
  exportLiveTranscript,
  LIVE_EXPORT_FORMATS,
  timedExportUnavailable,
  liveExportSelection,
  liveExportSessions,
  upsertLiveSegment,
  type LiveExportFormat,
  type LiveExportInput,
  type RealtimeSegmentMetadata,
} from "./realtimeTranscript";

type Props = {
  ownerUserId: string;
  projectId: string;
  csrf: string;
  onCsrf: (csrf: string) => void;
  active: boolean;
  initialSegments?: string[];
  onSegmentsChange?: (segments: string[]) => void;
  onOpenBatch?: () => void;
  onScreenChange?: (screen: LiveScreenHeader | null) => void;
};

export type LiveScreenHeader = {
  projectId: string;
  title: string;
  description: string;
  focus: "none" | "heading" | "confirmation";
};

const LIVE_EXPORT_LABELS: Record<LiveExportFormat, { name: string; description: string }> = {
  docx: { name: "DOCX", description: "Документ с оформлением" },
  txt: { name: "TXT", description: "Текстовый файл" },
  md: { name: "Markdown", description: "Текст с разметкой" },
  srt: { name: "SRT", description: "Субтитры SubRip" },
  vtt: { name: "VTT", description: "Субтитры WebVTT" },
};
const LIVE_EXPORT_GROUPS = [
  { title: "Текст", formats: ["docx", "txt", "md"] },
  { title: "Субтитры", formats: ["srt", "vtt"] },
] as const;

const STATUS_LABELS: Omit<Record<RealtimeSessionStatus, string>, "connecting"> = {
  ready: "Готово к запуску",
  requesting_permission: "Ожидаем разрешение браузера",
  reconnecting: "Восстанавливаем соединение · Live-сессия продолжается",
  connected: "Соединение установлено",
  transcribing: "Распознаём речь",
  stopping: "Завершаем сессию",
  stopped: "Остановлено",
  closed: "Соединение закрыто",
};

const FAILURE_MESSAGES: Record<string, string> = {
  provider_authentication_rejected:
    "ElevenLabs отклонил основной ключ. Обновите профиль в настройках.",
  provider_request_rejected:
    "ElevenLabs отклонил запрос одноразового доступа.",
  provider_rate_limited:
    "ElevenLabs временно ограничил новые realtime-сессии. Повторите позже.",
  provider_timeout: "ElevenLabs не ответил вовремя. Повторите запуск.",
  provider_unavailable: "ElevenLabs временно недоступен. Повторите запуск.",
  malformed_provider_response:
    "ElevenLabs вернул некорректный одноразовый доступ.",
};

const CREDENTIAL_REQUEST_TIMEOUT_MS = 15_000;
const REALTIME_DRAFT_REQUEST_TIMEOUT_MS = 15_000;

function capabilityFailureMessage(
  error: unknown,
  provider: "elevenlabs" | "yandex",
) {
  const providerName = provider === "yandex" ? "Yandex SpeechKit" : "ElevenLabs";
  if (!(error instanceof ApiError) || !error.data) {
    return error instanceof Error
      ? error.message
      : "Не удалось подготовить realtime-сессию.";
  }
  const data = error.data as { detail?: { reason?: unknown } };
  const reason = data.detail?.reason;
  return typeof reason === "string" && FAILURE_MESSAGES[reason]
    ? FAILURE_MESSAGES[reason].replaceAll("ElevenLabs", providerName)
    : error.message;
}

function credentialLabel(credential: Credential) {
  return credential.active_version
    ? `${credential.label} · v${credential.active_version}`
    : credential.label;
}

function formatElapsed(totalSeconds: number) {
  const bounded = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(bounded / 3600);
  const minutes = Math.floor((bounded % 3600) / 60);
  const seconds = bounded % 60;
  const minuteSecond = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${minuteSecond}`
    : minuteSecond;
}

function segmentsArePrefix(prefix: string[], candidate: string[]) {
  return (
    prefix.length <= candidate.length &&
    prefix.every((segment, index) => segment === candidate[index])
  );
}

function transcriptFilename(format: LiveExportFormat = "txt", now = new Date()) {
  const timestamp = now
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/[:T]/g, "-");
  return `studio-live-transcript-${timestamp}.${format}`;
}

export function LiveTranscriptionPanel({
  ownerUserId,
  projectId,
  csrf,
  onCsrf,
  active,
  initialSegments = [],
  onSegmentsChange,
  onOpenBatch,
  onScreenChange,
}: Props) {
  const [credentials, setCredentials] = useState<Credential[]>([]);
  const [provider, setProvider] = useState<"elevenlabs" | "yandex">(
    "elevenlabs",
  );
  const [credentialId, setCredentialId] = useState("");
  const [credentialsState, setCredentialsState] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [credentialsMessage, setCredentialsMessage] = useState("");
  const [providerCatalog, setProviderCatalog] = useState<
    SttProviderCapability[]
  >([]);
  const [providerCatalogState, setProviderCatalogState] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [captureMode, setCaptureMode] = useState(() => {
    if (typeof navigator.mediaDevices?.getDisplayMedia === "function") return "tab";
    return typeof navigator.mediaDevices?.getUserMedia === "function" ? "microphone" : "";
  });
  const displayAudio = captureMode.startsWith("tab") || captureMode.startsWith("window");
  const microphone = captureMode.endsWith("microphone");
  const [microphoneDeviceId, setMicrophoneDeviceId] = useState("");
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [language, setLanguage] =
    useState<TranscriptionLanguageMode>("ru");
  const [status, setStatus] = useState<RealtimeSessionStatus>("ready");
  const [partial, setPartial] = useState("");
  const [segments, setSegments] = useState<string[]>(() => [
    ...initialSegments,
  ]);
  const [error, setError] = useState("");
  const [sourceError, setSourceError] = useState("");
  const [exportNotice, setExportNotice] = useState("");
  const [inputLevel, setInputLevel] = useState(0);
  const [displayInputLevel, setDisplayInputLevel] = useState(0);
  const [microphoneInputLevel, setMicrophoneInputLevel] = useState(0);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [exportFormat, setExportFormat] = useState<LiveExportFormat>("txt");
  const [exportSession, setExportSession] = useState("");
  const [savedSessionOpen, setSavedSessionOpen] = useState(false);
  const [exportFlow, setExportFlow] = useState<{
    input: LiveExportInput;
    file?: { format: LiveExportFormat; name: string; blob: Blob };
  } | null>(null);
  const [exportFlowError, setExportFlowError] = useState("");
  const [segmentMetadata, setSegmentMetadata] = useState<(RealtimeSegmentMetadata | null)[]>(initialSegments.map(() => null));
  const [followTranscript, setFollowTranscript] = useState(true);
  const [recoveryCandidate, setRecoveryCandidate] =
    useState<RealtimeDraft | null>(null);
  const [recoveryState, setRecoveryState] = useState<
    "loading" | "ready" | "error"
  >("loading");
  const [draftStatus, setDraftStatus] = useState<
    "idle" | "saving" | "saved" | "degraded"
  >("idle");
  const [youtubeEndpoint, setYoutubeEndpoint] = useState("");
  const [webhookEndpoint, setWebhookEndpoint] = useState("");
  const [consumersOpen, setConsumersOpen] = useState(false);
  const [consumerStatus, setConsumerStatus] = useState<Record<string, string>>(
    {},
  );
  const [historyVersion, setHistoryVersion] = useState(0);
  const [preparingStart, setPreparingStart] = useState(false);
  const [clearRequested, setClearRequested] = useState(false);
  const [keepCaptureOpen, setKeepCaptureOpen] = useState(false);
  const [clearPending, setClearPending] = useState(false);
  const [clearBoundaryPending, setClearBoundaryPending] = useState(false);
  const startButtonRef = useRef<HTMLButtonElement>(null);
  const stopButtonRef = useRef<HTMLButtonElement>(null);
  const clearBackRef = useRef<HTMLButtonElement>(null);
  const clearTriggerRef = useRef<HTMLButtonElement>(null);
  const clearReturnFocus = useRef<"trigger" | "start" | "stop" | null>(null);
  const startingRef = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;
  const captureEpochRef = useRef(0);
  const controllerRef = useRef<RealtimeSessionController | null>(null);
  const credentialRequestEpochsRef = useRef(new Map<string, number>());
  const credentialRequestControllersRef = useRef(
    new Map<string, AbortController>(),
  );
  const sessionStartedAtRef = useRef<number | null>(null);
  const committedRef = useRef<HTMLDivElement | null>(null);
  const segmentsRef = useRef([...initialSegments]);
  const segmentMetadataRef = useRef<(RealtimeSegmentMetadata | null)[]>(initialSegments.map(() => null));
  const partialRef = useRef("");
  const draftRef = useRef<RealtimeDraft | null>(null);
  const localSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const serverSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const draftMutationGenerationRef = useRef(0);
  const draftDeletionGenerationRef = useRef(0);
  const draftDeletePendingRef = useRef(false);
  const partialCheckpointTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const csrfRef = useRef(csrf);
  const onCsrfRef = useRef(onCsrf);
  const captionChannelRef = useRef<BroadcastChannel | null>(null);
  const [overlayId] = useState(newRealtimeClientSessionId);
  const [overlayError, setOverlayError] = useState(false);
  const consumerSequenceRef = useRef(0);
  const microphoneSupported = Boolean(
    navigator.mediaDevices?.getUserMedia,
  );
  const displayAudioSupported = Boolean(
    navigator.mediaDevices?.getDisplayMedia,
  );

  const running = [
    "requesting_permission",
    "connecting",
    "reconnecting",
    "connected",
    "transcribing",
    "stopping",
  ].includes(status);
  const providerCapability = providerCatalog.find(
    (candidate) => candidate.provider === provider,
  );
  const realtimeCapability = providerCapability?.modes.find(
    (candidate) => candidate.mode === "realtime",
  );
  const providerName =
    providerCapability?.display_name ??
    (provider === "yandex" ? "Yandex SpeechKit" : "ElevenLabs");
  const providerBlocker =
    providerCatalogState === "ready" && !providerCapability
      ? "Выбранный STT-провайдер отсутствует в актуальном каталоге Studio"
      : providerCapability
        ? !providerCapability.byok_enabled
          ? `${providerName} пока не включён оператором Studio`
          : !realtimeCapability
            ? `${providerName} не поддерживает Live-транскрибацию`
            : !realtimeCapability.health.available
              ? `${providerName} временно недоступен в Live-режиме`
              : ""
        : "";
  const activeProviderCredentials = credentials.filter(
    (credential) => credential.provider === provider,
  );
  const transcript = useMemo(() => segments.join("\n"), [segments]);
  const exportSessions = useMemo(() => liveExportSessions(segmentMetadata), [segmentMetadata]);
  const selectedExportSession = exportSessions.includes(exportSession) ? exportSession : "";
  const selectedExportInput = useMemo(() =>
    liveExportSelection({ segments, metadata: segmentMetadata, partial }, selectedExportSession),
  [segments, segmentMetadata, partial, selectedExportSession]);
  const selectedExportTimingBlocker = useMemo(() => timedExportUnavailable(selectedExportInput), [selectedExportInput]);
  const actionableDraftText = useMemo(
    () => realtimeTranscriptText(segments, partial),
    [segments, partial],
  );
  const exportTimingBlocker = exportFlow ? timedExportUnavailable(exportFlow.input) : null;
  const recoveringConnection = status === "reconnecting";
  const statusText = status === "connecting" ? `Подключаемся к ${providerName}` : STATUS_LABELS[status];
  const sourceUnavailable = Boolean(sourceError) && !running;
  const liveScreenTitle = clearRequested ? "Очистить выбранную сессию?"
    : exportFlow?.file ? `Файл ${LIVE_EXPORT_LABELS[exportFlow.file.format].name} подготовлен`
    : exportFlow ? "Экспорт Live-текста"
    : savedSessionOpen ? "Сохранённая Live-сессия"
    : sourceUnavailable ? "Источник недоступен"
    : recoveringConnection ? "Восстанавливаем соединение"
    : running ? "Расшифровка в реальном времени" : null;
  const liveScreenDescription = clearRequested ? "Остальные сессии и скачанные файлы сохранятся."
    : exportFlow?.file ? LIVE_EXPORT_LABELS[exportFlow.file.format].description
    : exportFlow ? (exportTimingBlocker ?? "Подтверждённые таймкоды есть.")
    : recoveringConnection ? "Сессия продолжается. Подтверждённый текст доступен."
    : sourceUnavailable ? "Проверьте разрешение браузера или выберите другой источник."
    : running ? (displayAudio && microphone ? "Микрофон и звук вкладки или экрана."
      : microphone ? "Микрофон или аудиовход." : "Звук вкладки или экрана.")
    : "Текст хранится в Studio до ручной очистки.";
  const focusedLiveView = savedSessionOpen || exportFlow !== null || sourceUnavailable || clearRequested;
  csrfRef.current = csrf;
  onCsrfRef.current = onCsrf;

  useEffect(() => {
    onScreenChange?.(active && liveScreenTitle
      ? {
        projectId,
        title: liveScreenTitle,
        description: liveScreenDescription,
        focus: clearRequested ? "confirmation" : running ? "none" : "heading",
      }
      : null);
  }, [active, clearRequested, liveScreenDescription, liveScreenTitle, onScreenChange, projectId, running]);

  useEffect(() => {
    if (clearRequested) {
      if (!onScreenChange) clearBackRef.current?.focus();
      return;
    }
    const target = clearReturnFocus.current;
    if (target && active) {
      clearReturnFocus.current = null;
      const element = target === "trigger" ? clearTriggerRef : target === "stop" ? stopButtonRef : startButtonRef;
      const frame = requestAnimationFrame(() => element.current?.focus());
      return () => cancelAnimationFrame(frame);
    }
  }, [active, clearRequested, onScreenChange]);

  useEffect(() => {
    if (!active || !clearRequested || clearPending) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setClearRequested(false);
      setError("");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [active, clearPending, clearRequested]);

  useEffect(() => {
    const name = realtimeCaptionChannel(overlayId);
    if (typeof BroadcastChannel === "undefined" || !name) return;
    const channel = new BroadcastChannel(name);
    captionChannelRef.current = channel;
    channel.onmessage = ({ data }) => {
      if (data === REALTIME_CAPTION_READY) {
        channel.postMessage(makeRealtimeCaptionMessage(projectId, segmentsRef.current, partialRef.current));
      }
    };
    return () => {
      channel.close();
      if (captionChannelRef.current === channel) captionChannelRef.current = null;
    };
  }, [overlayId, projectId]);

  function publishCaption(committed: string[], currentPartial: string) {
    captionChannelRef.current?.postMessage(
      makeRealtimeCaptionMessage(projectId, committed, currentPartial),
    );
  }

  function deliverCommittedCaption(text: string) {
    const sequence = consumerSequenceRef.current++;
    const targets = [
      { kind: "youtube_live" as const, endpoint: youtubeEndpoint.trim() },
      { kind: "webhook" as const, endpoint: webhookEndpoint.trim() },
    ].filter((target) => target.endpoint);
    for (const target of targets) {
      setConsumerStatus((current) => ({ ...current, [target.kind]: "Отправляем…" }));
      void deliverRealtimeConsumer(
        projectId,
        target.kind,
        target.endpoint,
        text,
        sequence,
        csrfRef.current,
        onCsrfRef.current,
      ).then(
        () =>
          setConsumerStatus((current) => ({
            ...current,
            [target.kind]: "Доставлено",
          })),
        () =>
          setConsumerStatus((current) => ({
            ...current,
            [target.kind]: "Ошибка доставки; основная транскрибация продолжается",
          })),
      );
    }
  }

  function enqueueLocalDraftSave(nextDraft: RealtimeDraft) {
    const deletionGeneration = draftDeletionGenerationRef.current;
    const operation = localSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (
          draftDeletePendingRef.current ||
          deletionGeneration !== draftDeletionGenerationRef.current
        ) {
          return false;
        }
        try {
          await saveLocalRealtimeDraft(nextDraft);
          return true;
        } catch {
          return false;
        }
      });
    localSaveQueueRef.current = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  function enqueueServerDraftSave(nextDraft: RealtimeDraft) {
    const deletionGeneration = draftDeletionGenerationRef.current;
    const operation = serverSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        if (
          draftDeletePendingRef.current ||
          deletionGeneration !== draftDeletionGenerationRef.current
        ) {
          return false;
        }
        try {
          const bounded = await runBoundedRequest(
            (signal) =>
              mutateWithCsrfRetry<unknown>(
                `/projects/${projectId}/realtime/drafts/${encodeURIComponent(nextDraft.client_session_id)}`,
                csrfRef.current,
                onCsrfRef.current,
                {
                  method: "PUT",
                  signal,
                  body: JSON.stringify({
                    revision: nextDraft.revision,
                    committed_segments: nextDraft.committed_segments,
                    segment_metadata: nextDraft.segment_metadata,
                    partial: nextDraft.partial,
                  }),
                },
              ),
            REALTIME_DRAFT_REQUEST_TIMEOUT_MS,
          );
          if (bounded.status !== "completed") return false;
          const response = bounded.value;
          const metadata =
            response && typeof response === "object"
              ? (response as { draft?: unknown }).draft
              : null;
          return Boolean(
            metadata &&
              typeof metadata === "object" &&
              (metadata as { client_session_id?: unknown }).client_session_id ===
                nextDraft.client_session_id &&
              (metadata as { revision?: unknown }).revision ===
                nextDraft.revision,
          );
        } catch {
          return false;
        }
      });
    serverSaveQueueRef.current = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async function persistDraft(nextDraft: RealtimeDraft) {
    const generation = draftMutationGenerationRef.current;
    const localWrite = enqueueLocalDraftSave(nextDraft);
    const serverWrite = enqueueServerDraftSave(nextDraft);
    const [localSaved, serverSaved] = await Promise.all([
      localWrite,
      serverWrite,
    ]);
    if (
      !mountedRef.current ||
      generation !== draftMutationGenerationRef.current ||
      draftRef.current?.client_session_id !== nextDraft.client_session_id ||
      draftRef.current?.revision !== nextDraft.revision
    ) {
      return localSaved || serverSaved;
    }
    setDraftStatus(localSaved && serverSaved ? "saved" : "degraded");
    return localSaved || serverSaved;
  }

  function checkpointDraft(
    committedSegments: string[],
    latestPartial: string,
    reportStatus = true,
  ) {
    if (
      draftDeletePendingRef.current ||
      (committedSegments.length === 0 && !latestPartial)
    ) {
      return;
    }
    const nextRevision = (draftRef.current?.revision ?? 0) + 1;
    let nextDraft: RealtimeDraft;
    try {
      nextDraft = makeRealtimeDraft({
        ownerUserId,
        projectId,
        clientSessionId:
          draftRef.current?.client_session_id ?? newRealtimeClientSessionId(),
        revision: nextRevision,
        committedSegments,
        segmentMetadata: segmentMetadataRef.current,
        partial: latestPartial,
      });
    } catch {
      if (reportStatus) {
        setDraftStatus("degraded");
        setError(
          "Live-текст превысил безопасный размер временного черновика. Скачайте текущий текст.",
        );
      }
      return;
    }
    draftRef.current = nextDraft;
    if (reportStatus) setDraftStatus("saving");
    void persistDraft(nextDraft);
  }

  function schedulePartialCheckpoint(nextPartial: string) {
    if (partialCheckpointTimerRef.current !== null) {
      window.clearTimeout(partialCheckpointTimerRef.current);
    }
    partialCheckpointTimerRef.current = window.setTimeout(() => {
      partialCheckpointTimerRef.current = null;
      checkpointDraft(segmentsRef.current, nextPartial);
    }, REALTIME_PARTIAL_CHECKPOINT_DEBOUNCE_MS);
  }

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;
    setRecoveryState("loading");
    setRecoveryCandidate(null);
    void Promise.all([
      loadLocalRealtimeDraft(ownerUserId, projectId).catch(() => null),
      runBoundedRequest(
        (signal) =>
          api<unknown>(`/projects/${projectId}/realtime/drafts/latest`, {
            signal,
            ignoredAbortReason: JOB_MUTATION_TIMEOUT_REASON,
          }),
        REALTIME_DRAFT_REQUEST_TIMEOUT_MS,
      )
        .then((bounded) => {
          if (bounded.status !== "completed") return undefined;
          const candidate = bounded.value;
          const parsed = parseLatestRealtimeDraftResponse(
            candidate,
            ownerUserId,
            projectId,
          );
          if (parsed === undefined) throw new Error("invalid_realtime_draft_response");
          return parsed;
        })
        .catch(() => undefined),
    ]).then(async ([localDraft, serverDraft]) => {
      if (cancelled) return;
      let recoveryUnavailable = serverDraft === undefined;
      let candidate = newestRealtimeDraft(localDraft, serverDraft ?? null);
      if (candidate && candidate.client_session_id !== serverDraft?.client_session_id) {
        const localCandidate = candidate;
        const verified = await runBoundedRequest(signal => api<unknown>(
          `/projects/${projectId}/realtime/drafts/${encodeURIComponent(localCandidate.client_session_id)}`,
          {signal, cache:"no-store"}), REALTIME_DRAFT_REQUEST_TIMEOUT_MS).catch(() => null);
        if (cancelled) return;
        if (verified?.status === "completed" && verified.value && typeof verified.value === "object"
          && (verified.value as {cleared?:unknown}).cleared === true && (verified.value as {draft?:unknown}).draft === null) {
          await deleteLocalRealtimeDraft(ownerUserId, projectId, localCandidate.client_session_id).catch(() => undefined);
          if (cancelled) return;
          candidate = serverDraft ?? null;
        } else if (verified?.status !== "completed" || parseLatestRealtimeDraftResponse(verified.value, ownerUserId, projectId) === undefined) {
          recoveryUnavailable = true;
        }
      }
      if (cancelled) return;
      setRecoveryState(recoveryUnavailable ? "error" : "ready");
      if (
        candidate &&
        (candidate.committed_segments.length > 0 || candidate.partial)
      ) {
        setRecoveryCandidate(candidate);
      }
    });
    return () => {
      if (
        partialRef.current &&
        draftRef.current?.partial !== partialRef.current
      ) {
        checkpointDraft(segmentsRef.current, partialRef.current, false);
      }
      cancelled = true;
      mountedRef.current = false;
      captureEpochRef.current += 1;
      draftMutationGenerationRef.current += 1;
      if (partialCheckpointTimerRef.current !== null) {
        window.clearTimeout(partialCheckpointTimerRef.current);
        partialCheckpointTimerRef.current = null;
      }
    };
  }, [ownerUserId, projectId]);

  useEffect(() => {
    const flushDraft = () => {
      if (
        partialRef.current &&
        draftRef.current?.partial !== partialRef.current
      ) {
        checkpointDraft(segmentsRef.current, partialRef.current);
      }
    };
    window.addEventListener("pagehide", flushDraft);
    return () => window.removeEventListener("pagehide", flushDraft);
  }, [ownerUserId, projectId]);

  useEffect(() => {
    const startedAt = sessionStartedAtRef.current;
    if (!running || startedAt === null) return;
    const updateElapsed = () =>
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    updateElapsed();
    const timer = window.setInterval(updateElapsed, 1000);
    return () => window.clearInterval(timer);
  }, [running, status]);

  useEffect(() => {
    const committed = committedRef.current;
    if (!committed || !followTranscript) return;
    committed.scrollTop = committed.scrollHeight;
  }, [segments, followTranscript]);

  const loadCredentials = async () => {
    setCredentialsState("loading");
    setCredentialsMessage("");
    await settleLatestRequest(
      credentialRequestEpochsRef.current,
      "live:credentials",
      requestCredentialCollection,
      (credentialCollection) => {
        const activeCredentials = credentialCollection.filter(
          (credential) =>
            (credential.provider === "elevenlabs" ||
              credential.provider === "yandex") &&
            credential.status === "active",
        );
        setCredentials(activeCredentials);
        const matchingCredentials = activeCredentials.filter(
          (credential) => credential.provider === provider,
        );
        setCredentialId((selected) =>
          matchingCredentials.some((credential) => credential.id === selected)
            ? selected
            : (matchingCredentials[0]?.id ?? ""),
        );
        setCredentialsState("ready");
        setCredentialsMessage("");
      },
      () => {
        setCredentials([]);
        setCredentialId("");
        setCredentialsState("error");
        setCredentialsMessage(
          "Не удалось загрузить профили STT. Повторите попытку.",
        );
      },
      {
        controllers: credentialRequestControllersRef.current,
        timeoutMs: CREDENTIAL_REQUEST_TIMEOUT_MS,
      },
    );
  };

  const loadProviderCatalog = async () => {
    setProviderCatalogState("loading");
    await settleLatestRequest(
      credentialRequestEpochsRef.current,
      "live:providers",
      requestSttProviderCatalog,
      (catalog) => {
        setProviderCatalog(catalog);
        setProviderCatalogState("ready");
      },
      () => {
        setProviderCatalog([]);
        setProviderCatalogState("error");
      },
      {
        controllers: credentialRequestControllersRef.current,
        timeoutMs: CREDENTIAL_REQUEST_TIMEOUT_MS,
      },
    );
  };

  useEffect(() => {
    void loadCredentials();
    void loadProviderCatalog();
    return () => {
      cancelLatestRequests(
        credentialRequestEpochsRef.current,
        credentialRequestControllersRef.current,
      );
    };
  }, [projectId]);

  useEffect(() => {
    setCredentialId((selected) =>
      activeProviderCredentials.some((credential) => credential.id === selected)
        ? selected
        : (activeProviderCredentials[0]?.id ?? ""),
    );
  }, [provider, credentials]);

  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const available = await navigator.mediaDevices.enumerateDevices();
      const audioInputs = available.filter(
        (device) => device.kind === "audioinput",
      );
      setDevices(audioInputs);
      setMicrophoneDeviceId((selected) =>
        selected && !audioInputs.some((device) => device.deviceId === selected)
          ? ""
          : selected,
      );
    } catch {
      setError(
        "Браузер пока не показывает аудиоустройства. После первого разрешения список обновится.",
      );
    }
  }

  useEffect(() => {
    void refreshDevices();
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    const handler = () => void refreshDevices();
    mediaDevices.addEventListener("devicechange", handler);
    return () => mediaDevices.removeEventListener("devicechange", handler);
  }, []);

  useEffect(() => {
    const dispose = () => {
      controllerRef.current?.dispose();
      controllerRef.current = null;
    };
    window.addEventListener("pagehide", dispose);
    return () => {
      window.removeEventListener("pagehide", dispose);
      dispose();
    };
  }, [projectId]);

  useEffect(() => {
    const controller = controllerRef.current;
    if (active || !controller?.active) return;
    controller.stop();
    setExportNotice(
      "Live-сессия остановлена при переходе в пакетный режим. Текст сохранён в этой вкладке.",
    );
  }, [active]);

  useEffect(() => {
    if (!running && !actionableDraftText) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warnBeforeUnload);
    return () => window.removeEventListener("beforeunload", warnBeforeUnload);
  }, [running, actionableDraftText]);

  function resetVisibleDraft() {
    if (partialCheckpointTimerRef.current !== null) {
      window.clearTimeout(partialCheckpointTimerRef.current);
      partialCheckpointTimerRef.current = null;
    }
    draftRef.current = null;
    segmentsRef.current = [];
    segmentMetadataRef.current = [];
    partialRef.current = "";
    setSegments([]); setSegmentMetadata([]); setPartial("");
    onSegmentsChange?.([]);
    setRecoveryCandidate(null);
    setDraftStatus("idle");
    setSourceError("");
    setSavedSessionOpen(false);
    setExportFlow(null);
    setExportSession("");
    publishCaption([], "");
  }

  async function openSavedSession(candidate: RealtimeDraft, studioCopyConfirmed: boolean) {
    if (running || startingRef.current || draftDeletePendingRef.current || !activeRef.current) return;
    const generation = captureEpochRef.current;
    if (draftRef.current?.client_session_id !== candidate.client_session_id && realtimeTranscriptText(segmentsRef.current, partialRef.current)) {
      checkpointDraft(segmentsRef.current, partialRef.current);
      if (!draftRef.current || !(await persistDraft(draftRef.current))) {
        setError("Текущий текст ещё не сохранён. Скачайте его перед переключением сессии.");
        return;
      }
    }
    if (captureEpochRef.current !== generation || startingRef.current || !mountedRef.current || !activeRef.current) return;
    resetVisibleDraft();
    draftRef.current = candidate;
    sessionStartedAtRef.current = null;
    setElapsedSeconds(0);
    segmentsRef.current = [...candidate.committed_segments];
    segmentMetadataRef.current = candidate.segment_metadata ?? candidate.committed_segments.map(() => null);
    partialRef.current = candidate.partial;
    setSegments(segmentsRef.current); setSegmentMetadata(segmentMetadataRef.current); setPartial(candidate.partial);
    onSegmentsChange?.(segmentsRef.current);
    setError("");
    setExportNotice(studioCopyConfirmed ? "" : "Открыта локальная копия. Эта версия текста в Studio пока не подтверждена.");
    setSavedSessionOpen(true);
  }

  async function start() {
    if (running || startingRef.current || draftDeletePendingRef.current || !activeRef.current) return;
    startingRef.current = true;
    setPreparingStart(true);
    try {
      if (realtimeTranscriptText(segmentsRef.current, partialRef.current)) {
        checkpointDraft(segmentsRef.current, partialRef.current);
        if (!draftRef.current || !(await persistDraft(draftRef.current))) {
          setError("Не удалось сохранить прежнюю сессию. Скачайте её текст перед новой записью.");
          return;
        }
      }
      if (!mountedRef.current || !activeRef.current) return;
      resetVisibleDraft();
      const captureEpoch = ++captureEpochRef.current;
      setClearBoundaryPending(false);
    setError("");
    setExportNotice("");
    sessionStartedAtRef.current = null;
    consumerSequenceRef.current = 0;
    setElapsedSeconds(0);
    setFollowTranscript(true);
    const controller = new RealtimeSessionController(
      {
        onStatus: (nextStatus) => {
          if (captureEpoch !== captureEpochRef.current) return;
          if (nextStatus === "stopped" || nextStatus === "closed") setHistoryVersion(value => value + 1);
          if (
            (nextStatus === "connected" || nextStatus === "transcribing") &&
            sessionStartedAtRef.current === null
          ) {
            sessionStartedAtRef.current = Date.now();
            setElapsedSeconds(0);
          }
          if (
            (nextStatus === "stopped" || nextStatus === "closed") &&
            sessionStartedAtRef.current !== null
          ) {
            setElapsedSeconds(
              Math.floor(
                (Date.now() - sessionStartedAtRef.current) / 1000,
              ),
            );
          }
          setStatus(nextStatus);
          if (nextStatus === "connected" && microphone) {
            void refreshDevices();
          }
        },
        onPartial: (text) => {
          if (captureEpoch !== captureEpochRef.current) return;
          partialRef.current = text;
          setPartial(text);
          publishCaption(segmentsRef.current, text);
          schedulePartialCheckpoint(text);
        },
        onCommitted: (text, metadata) => {
          if (captureEpoch !== captureEpochRef.current) return;
          if (partialCheckpointTimerRef.current !== null) {
            window.clearTimeout(partialCheckpointTimerRef.current);
            partialCheckpointTimerRef.current = null;
          }
          const update = upsertLiveSegment(segmentsRef.current, segmentMetadataRef.current, text, metadata);
          const next = update.segments;
          const nextMetadata = update.metadata;
          segmentsRef.current = next;
          segmentMetadataRef.current = nextMetadata;
          setSegmentMetadata(nextMetadata);
          // A transport gap does not confirm or discard the provider's partial text.
          if (update.inserted && !metadata?.gap) partialRef.current = "";
          checkpointDraft(next, partialRef.current);
          setPartial(partialRef.current);
          setSegments(next);
          onSegmentsChange?.(next);
          publishCaption(next, partialRef.current);
          if (update.inserted && !metadata?.gap) deliverCommittedCaption(text);
        },
        onError: (message, kind) => {
          if (captureEpoch !== captureEpochRef.current) return;
          if (kind === "source") setSourceError(message);
          else setError(message);
        },
        onClearBoundaryPending: (pending) => { if (captureEpoch === captureEpochRef.current) setClearBoundaryPending(pending); },
        onInputLevel: (level) => { if (captureEpoch === captureEpochRef.current) setInputLevel(level); },
        onSourceLevel: (kind, level) => {
          if (captureEpoch !== captureEpochRef.current) return;
          if (kind === "display") setDisplayInputLevel(level);
          else setMicrophoneInputLevel(level);
        },
      },
      {
        requestCapability: async (signal) => {
          try {
            return await mutateWithCsrfRetry(
              `/projects/${projectId}/realtime/capability`,
              csrf,
              onCsrf,
              {
                method: "POST",
                signal,
                body: JSON.stringify({
                  provider_credential_id: credentialId || null,
                  language,
                  provider,
                }),
              },
            );
          } catch (capabilityError) {
            throw new Error(capabilityFailureMessage(capabilityError, provider), {
              cause: capabilityError,
            });
          }
        },
      },
    );
    controllerRef.current?.dispose();
    controllerRef.current = controller;
    await controller.start({
      displayAudio,
      preferredDisplaySurface: displayAudio ? (captureMode.startsWith("window") ? "window" : "browser") : undefined,
      microphone,
      microphoneDeviceId: microphoneDeviceId || undefined,
    });
    } finally {
      startingRef.current = false;
      setPreparingStart(false);
    }
  }

  function stop() {
    controllerRef.current?.stop();
  }

  function openCaptionWindow() {
    const popup = window.open(
      "/realtime-overlay?" + new URLSearchParams({ project: projectId }) + "#" + overlayId,
      "studio-realtime-overlay-" + overlayId,
      "popup,width=1280,height=720",
    );
    setOverlayError(!popup);
  }

  function openClearScreen() {
    clearReturnFocus.current = "trigger";
    setKeepCaptureOpen(false);
    setError("");
    setClearRequested(true);
  }

  async function copyTranscript() {
    if (!actionableDraftText) return;
    try {
      await navigator.clipboard.writeText(actionableDraftText);
      setExportNotice("Текст скопирован в буфер обмена.");
    } catch {
      setExportNotice("");
      setError("Браузер не разрешил копирование. Используйте скачивание.");
    }
  }

  function downloadTextFile(text: string) {
    if (!text) return;
    downloadExportFile(new Blob([text], { type: "text/plain;charset=utf-8" }), transcriptFilename());
    setExportNotice("Текст сохранён в файл .txt.");
  }

  function currentExportInput() {
    return liveExportSelection({
      segments: segmentsRef.current,
      metadata: segmentMetadataRef.current,
      partial: partialRef.current,
      ...(sessionStartedAtRef.current !== null ? { startedAt: new Date(sessionStartedAtRef.current).toISOString() } : {}),
    }, selectedExportSession);
  }

  function downloadTranscript() {
    downloadFormattedTranscript(currentExportInput());
  }

  function downloadFormattedTranscript(input: LiveExportInput, format = exportFormat) {
    try {
      const result = exportLiveTranscript(input, format);
      downloadExportFile(new Blob([result.bytes], { type: result.mime }), transcriptFilename(format));
      setExportNotice(`Текст сохранён в файл .${format}.`);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Не удалось сохранить файл. Текст остаётся доступен.");
    }
  }

  function downloadExportFile(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  function openExportFlow() {
    if (!actionableDraftText || running || preparingStart || clearPending) return;
    setExportFlowError("");
    setExportFlow({ input: currentExportInput() });
  }

  function prepareExportFile(format: LiveExportFormat) {
    if (!exportFlow) return;
    setExportFlowError("");
    try {
      const result = exportLiveTranscript(exportFlow.input, format);
      setExportFlow({
        input: exportFlow.input,
        file: { format, name: transcriptFilename(format), blob: new Blob([result.bytes], { type: result.mime }) },
      });
    } catch (failure) {
      setExportFlowError(failure instanceof Error ? failure.message : "Не удалось подготовить файл. Текст остаётся доступен.");
    }
  }

  async function deleteDraft(draft: RealtimeDraft) {
    if (draftDeletePendingRef.current) return false;
    draftDeletePendingRef.current = true;
    draftMutationGenerationRef.current += 1;
    draftDeletionGenerationRef.current += 1;
    if (partialCheckpointTimerRef.current !== null) {
      window.clearTimeout(partialCheckpointTimerRef.current);
      partialCheckpointTimerRef.current = null;
    }
    setDraftStatus("saving");
    const localDelete = localSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          await deleteLocalRealtimeDraft(ownerUserId, projectId, draft.client_session_id);
          return true;
        } catch {
          return false;
        }
      });
    localSaveQueueRef.current = localDelete.then(
      () => undefined,
      () => undefined,
    );
    const serverDelete = serverSaveQueueRef.current
      .catch(() => undefined)
      .then(async () => {
        try {
          const bounded = await runBoundedRequest(
            (signal) =>
              mutateWithCsrfRetry<unknown>(
                `/projects/${projectId}/realtime/drafts/${encodeURIComponent(draft.client_session_id)}`,
                csrfRef.current,
                onCsrfRef.current,
                { method: "DELETE", signal },
              ),
            REALTIME_DRAFT_REQUEST_TIMEOUT_MS,
          );
          if (bounded.status !== "completed") return false;
          const response = bounded.value;
          return Boolean(
            response &&
              typeof response === "object" &&
              (response as { ok?: unknown }).ok === true,
          );
        } catch {
          return false;
        }
      });
    serverSaveQueueRef.current = serverDelete.then(
      () => undefined,
      () => undefined,
    );
    try {
      const [localDeleted, serverDeleted] = await Promise.all([
        localDelete,
        serverDelete,
      ]);
      if (!localDeleted || !serverDeleted) {
        throw new Error("invalid_realtime_draft_delete_response");
      }
      if (draftRef.current?.client_session_id === draft.client_session_id) {
        draftRef.current = null;
      }
      setDraftStatus("idle");
      return true;
    } catch {
      setDraftStatus("degraded");
      setError(
        "Очистка всех копий черновика не подтверждена. Текст в этой вкладке сохранён; повторите действие.",
      );
      return false;
    } finally {
      draftDeletePendingRef.current = false;
    }
  }

  async function restoreRecoveryDraft() {
    let candidate = recoveryCandidate;
    if (!candidate) return;
    const recoveringId = candidate.client_session_id;
    const generation = captureEpochRef.current;
    const verified = await runBoundedRequest(signal => api<unknown>(
      `/projects/${projectId}/realtime/drafts/${encodeURIComponent(recoveringId)}`,
      {signal, cache:"no-store"}), REALTIME_DRAFT_REQUEST_TIMEOUT_MS).catch(() => null);
    if (generation !== captureEpochRef.current || running || startingRef.current || !mountedRef.current) return;
    if (verified?.status === "completed" && verified.value && typeof verified.value === "object"
      && (verified.value as {cleared?:unknown}).cleared === true && (verified.value as {draft?:unknown}).draft === null) {
      await deleteLocalRealtimeDraft(ownerUserId, projectId, candidate.client_session_id).catch(() => undefined);
      if (generation !== captureEpochRef.current || !mountedRef.current) return;
      setRecoveryCandidate(null);
      setExportNotice("Эта сессия уже очищена в Studio. Старая локальная копия не восстановлена.");
      return;
    }
    if (verified?.status === "completed") {
      const latest = parseLatestRealtimeDraftResponse(verified.value, ownerUserId, projectId);
      if (latest?.client_session_id === candidate.client_session_id) candidate = newestRealtimeDraft(candidate, latest)!;
    }
    const retainedSegments = [...segmentsRef.current];
    const candidateSegments = [...candidate.committed_segments];
    const candidateExtendsRetained = segmentsArePrefix(
      retainedSegments,
      candidateSegments,
    );
    const retainedExtendsCandidate = segmentsArePrefix(
      candidateSegments,
      retainedSegments,
    );
    if (!candidateExtendsRetained && !retainedExtendsCandidate) {
      setError(
        "Сохранённый Live-черновик отличается от текста в этой вкладке. Скачайте черновик и явно удалите его либо сохраните текущий текст отдельно; автоматическая замена заблокирована.",
      );
      return;
    }
    if (
      retainedExtendsCandidate &&
      retainedSegments.length > candidateSegments.length
    ) {
      let reconciled: RealtimeDraft;
      try {
        reconciled = makeRealtimeDraft({
          ownerUserId,
          projectId,
          clientSessionId: candidate.client_session_id,
          revision: candidate.revision + 1,
          committedSegments: retainedSegments,
          segmentMetadata: segmentMetadataRef.current,
          partial: partialRef.current,
        });
      } catch {
        setError(
          "Более полный текст сохранён в этой вкладке, но его не удалось согласовать с временным черновиком. Скачайте оба варианта перед удалением.",
        );
        return;
      }
      draftRef.current = reconciled;
      setSavedSessionOpen(true);
      setRecoveryCandidate(null);
      setDraftStatus("saving");
      void persistDraft(reconciled);
      setExportNotice(
        "Сохранён более полный текст из этой вкладки; старый Live-черновик не перезаписал его.",
      );
      return;
    }
    draftRef.current = candidate;
    segmentsRef.current = candidateSegments;
    sessionStartedAtRef.current = null;
    setElapsedSeconds(0);
    segmentMetadataRef.current = candidate.segment_metadata ?? candidateSegments.map(() => null);
    setSegmentMetadata(segmentMetadataRef.current);
    partialRef.current = candidate.partial;
    setSegments(candidateSegments);
    setPartial(candidate.partial);
    onSegmentsChange?.(candidateSegments);
    setRecoveryCandidate(null);
    setSavedSessionOpen(true);
    setDraftStatus("saving");
    void persistDraft(candidate);
    setExportNotice("Незавершённый Live-черновик восстановлен.");
  }

  async function discardRecoveryDraft() {
    const candidate = recoveryCandidate;
    if (!candidate) return;
    setError("");
    if (await deleteDraft(candidate)) {
      setRecoveryCandidate(null);
      setExportNotice("Временный Live-черновик удалён.");
    }
  }

  async function clearTranscript(stopCapture: boolean) {
    if (!actionableDraftText || clearPending) return;
    setError("");
    setClearPending(true);
    if (stopCapture) {
      captureEpochRef.current += 1;
      controllerRef.current?.stop();
      controllerRef.current?.dispose();
      controllerRef.current = null;
      setStatus("stopped");
      setClearBoundaryPending(false);
    }
    const currentDraft = draftRef.current;
    try {
      if (currentDraft && !(await deleteDraft(currentDraft))) return;
      const continuing = !stopCapture && controllerRef.current?.active === true;
      if (!stopCapture) controllerRef.current?.clearTranscript();
      resetVisibleDraft();
      setHistoryVersion(value => value + 1);
      setExportNotice(stopCapture ? "Запись остановлена, текст этой сессии очищен." : continuing
        ? "Текст очищен. Запись продолжается; новые реплики сохраняются отдельно от очищенного текста."
        : "Текст этой сессии очищен.");
      clearReturnFocus.current = continuing ? "stop" : "start";
      setClearRequested(false);
    } finally { setClearPending(false); }
  }

  const sourceReady =
    (displayAudio && displayAudioSupported) ||
    (microphone && microphoneSupported);
  const startDisabled = running || preparingStart || clearPending ||
                credentialsState !== "ready" ||
                recoveryState === "loading" ||
                recoveryCandidate !== null ||
                !sourceReady ||
                !credentialId ||
                Boolean(providerBlocker);
  const startReadinessLabel = !sourceReady ? "Выберите источник звука"
    : recoveryCandidate ? "Сначала выберите действие с черновиком"
    : !credentialId ? "Выберите ключ провайдера"
    : "Проверяем настройки и готовность провайдера";
  const inputPercent = Math.round(inputLevel * 100);
  const displayInputPercent = Math.round(displayInputLevel * 100);
  const microphoneInputPercent = Math.round(microphoneInputLevel * 100);
  const inputSignalLabel = running
    ? inputPercent >= 2
      ? "Сигнал есть"
      : "Тишина или очень тихий сигнал"
    : "Измерение начнётся после запуска";
  const audioMonitor = (
    <div className="live-input-level">
      <div className="split">
        <b>Входной сигнал</b>
        <span>{inputSignalLabel} · {inputPercent}%</span>
      </div>
      <meter
        aria-label="Уровень входного аудио"
        min="0"
        max="100"
        value={inputPercent}
      />
      <small>
        Рассчитывается только в браузере и не сохраняется.
      </small>
      {displayAudio && microphone && (
        <div
          className="live-source-levels"
          aria-label="Уровни источников смешанного аудио"
        >
          <label>
            Звук вкладки · {displayInputPercent}%
            <meter
              aria-label="Уровень звука вкладки"
              min="0"
              max="100"
              value={displayInputPercent}
            />
          </label>
          <label>
            Микрофон · {microphoneInputPercent}%
            <meter
              aria-label="Уровень микрофона"
              min="0"
              max="100"
              value={microphoneInputPercent}
            />
          </label>
          <small>
            Во время речи Studio автоматически приглушает звук вкладки.
            Если шкала микрофона остаётся на нуле, браузер или устройство
            не передаёт сигнал микрофона в смешанный поток.
          </small>
        </div>
      )}
    </div>
  );
  const exportSessionChoice = exportSessions.length > 0 && (exportSessions.length > 1 || segmentMetadata.some((item) => !item?.session_id)) && (
    <label>Текст для скачивания
      <select aria-label="Сессия скачивания Live" value={selectedExportSession} onChange={(event) => setExportSession(event.target.value)}>
        <option value="">Весь сохранённый текст</option>
        {exportSessions.map((id, index) => <option key={id} value={id}>Сессия {index + 1}: подтверждённый текст</option>)}
      </select>
    </label>
  );
  return (
    <section
      className="live-transcription"
      aria-label="Расшифровка в реальном времени"
    >
      <div className="live-workspace-content" hidden={focusedLiveView || running}>
      <header className="live-intro">
        <div>
          <h2>Расшифровка в реальном времени</h2>
          <p>
            Распознаёт микрофон, звук выбранной вкладки или экрана либо оба
            источника одновременно. Незавершённый текст можно восстановить
            до ручной очистки; звук не сохраняется.
          </p>
        </div>
        {!running && <span className={`live-status live-status-${status === "ready" && startDisabled ? "not-ready" : status}`} role="status">
          {status === "ready" && startDisabled ? startReadinessLabel : statusText}
        </span>}
      </header>

      {recoveryState === "loading" && (
        <p className="muted" role="status">
          Проверяем незавершённые Live-черновики…
        </p>
      )}
      {recoveryState === "error" && (
        <p className="error" role="alert">
          Восстановление из Studio сейчас недоступно. Локальный черновик, если
          он есть, всё равно можно восстановить ниже.
        </p>
      )}
      {recoveryCandidate && (
        <section className="notice live-recovery" aria-label="Восстановление Live-черновика">
          <div>
            <h3>Найден незавершённый Live-черновик</h3>
            <p>
              Обновлён {new Date(recoveryCandidate.updated_at).toLocaleString("ru-RU")}
              {" · "}подтверждённых фрагментов: {recoveryCandidate.committed_segments.length}
              {recoveryCandidate.partial ? " · есть неподтверждённый фрагмент" : ""}.
            </p>
          </div>
          <div className="actions">
            <button
              type="button"
              className="primary"
              onClick={() => void restoreRecoveryDraft()}
            >
              Восстановить
            </button>
            <button
              type="button"
              onClick={() => downloadTextFile(realtimeDraftDownloadText(recoveryCandidate))}
            >
              Скачать .txt
            </button>
            {(["docx", "md", "srt", "vtt"] as const).map((format) => (
              <button type="button" key={format}
                disabled={(format === "srt" || format === "vtt") && Boolean(timedExportUnavailable({ segments: recoveryCandidate.committed_segments, metadata: recoveryCandidate.segment_metadata, partial: recoveryCandidate.partial }))}
                onClick={() => downloadFormattedTranscript({ segments: recoveryCandidate.committed_segments, metadata: recoveryCandidate.segment_metadata, partial: recoveryCandidate.partial }, format)}>
                Скачать .{format}
              </button>
            ))}
            {timedExportUnavailable({ segments: recoveryCandidate.committed_segments, metadata: recoveryCandidate.segment_metadata, partial: recoveryCandidate.partial }) && <p className="muted">{timedExportUnavailable({ segments: recoveryCandidate.committed_segments, metadata: recoveryCandidate.segment_metadata, partial: recoveryCandidate.partial })}</p>}
            <button
              type="button"
              className="danger"
              disabled={draftStatus === "saving"}
              onClick={() => void discardRecoveryDraft()}
            >
              Удалить черновик
            </button>
            <button type="button" disabled={preparingStart || running} onClick={() => {
              setRecoveryCandidate(null);
              setExportNotice("Сохранённый текст доступен в списке Live-сессий. Можно начать отдельную запись.");
            }}>Начать отдельную запись</button>
          </div>
        </section>
      )}

      <div className="live-settings-workspace">
        <div className="live-config-grid">
        <section className="live-config-card">
          <h3>Источники звука</h3>
          <SelectionField label="Захват" value={captureMode} disabled={running || preparingStart}
            options={[
              { value: "microphone", label: "Микрофон", disabled: !microphoneSupported },
              { value: "tab", label: "Звук вкладки", disabled: !displayAudioSupported },
              { value: "window", label: "Звук окна или экрана", disabled: !displayAudioSupported },
              { value: "tab-microphone", label: "Звук вкладки и микрофон", disabled: !displayAudioSupported || !microphoneSupported },
              { value: "window-microphone", label: "Звук окна или экрана и микрофон", disabled: !displayAudioSupported || !microphoneSupported },
              { value: "", label: "Без источника" },
            ]}
            onChange={setCaptureMode} />
          {displayAudioSupported && displayAudio && <p className="muted">В диалоге браузера выберите источник и включите передачу звука.</p>}
          {!displayAudioSupported && <p className="muted">Этот браузер не поддерживает захват звука вкладки или экрана.</p>}
          {!microphoneSupported && <p className="muted">Этот браузер не поддерживает захват микрофона.</p>}
          {microphone && (
            <label>
              Устройство ввода
              <select
                value={microphoneDeviceId}
                disabled={running}
                onChange={(event) =>
                  setMicrophoneDeviceId(event.target.value)
                }
              >
                <option value="">По умолчанию</option>
                {devices.map((device, index) => (
                  <option key={device.deviceId || index} value={device.deviceId}>
                    {device.label || `Аудиовход ${index + 1}`}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!sourceReady && (
            <p className="error">Выберите хотя бы один источник аудио.</p>
          )}
          {!running && audioMonitor}
        </section>

        <section
          className="live-config-card"
          aria-busy={
            credentialsState === "loading" ||
            providerCatalogState === "loading" ||
            undefined
          }
        >
          <h3>Распознавание</h3>
          <SelectionField label="Провайдер и язык" title="Распознавание" value={provider + ":" + language}
            disabled={running || preparingStart}
            options={([
              ["elevenlabs", "ElevenLabs"], ["yandex", "Yandex SpeechKit"],
            ] as const).flatMap(([kind, name]) => {
              const disabled = providerCatalogState === "ready"
                && providerCatalog.find((candidate) => candidate.provider === kind)?.byok_enabled !== true;
              return [
                { value: kind + ":ru", label: name + " · Русский", disabled },
                { value: kind + ":en", label: name + " · Английский", disabled },
                { value: kind + ":detect", label: name + " · Определить автоматически", disabled },
              ];
            })}
            onChange={(value) => {
              const [nextProvider, nextLanguage] = value.split(":") as [typeof provider, TranscriptionLanguageMode];
              setProvider(nextProvider);
              setLanguage(nextLanguage);
            }} />
          {providerCatalogState === "error" && (
            <p className="muted" role="status">
              Не удалось обновить доступность провайдеров. Studio проверит её
              при запуске сессии.
            </p>
          )}
          {providerBlocker && (
            <p className="error" role="alert">
              {providerBlocker}
            </p>
          )}
          <label>
            Профиль {providerName}
            <select
              value={credentialId}
              disabled={running || credentialsState !== "ready"}
              onChange={(event) => setCredentialId(event.target.value)}
            >
              {activeProviderCredentials.length === 0 && (
                <option value="">Активный профиль не найден</option>
              )}
              {activeProviderCredentials.map((credential) => (
                <option key={credential.id} value={credential.id}>
                  {credentialLabel(credential)}
                </option>
              ))}
            </select>
          </label>
          {credentialsState === "loading" && (
            <p role="status" className="muted">
              Загружаем профили STT…
            </p>
          )}
          {credentialsState === "ready" && activeProviderCredentials.length === 0 && (
            <p className="notice" role="status">Для выбранного распознавания нужен активный ключ.</p>
          )}
          {credentialsState === "error" && (
            <div className="error">
              <p role="alert">{credentialsMessage}</p>
              <button
                type="button"
                className="secondary"
                onClick={() => void loadCredentials()}
              >
                Повторить загрузку профилей
              </button>
            </div>
          )}
          <details className="technical-details">
            <summary>Технические параметры</summary>
            <p className="muted">
              Provider: {providerName} · mode: realtime · segment detection:
              VAD.
            </p>
          </details>
        </section>
        </div>
        <aside className="live-settings-history" aria-label="Сохранённые Live-сессии">
          <RealtimeSessionHistory
            ownerUserId={ownerUserId}
            projectId={projectId}
            disabled={running || preparingStart}
            currentDraft={draftRef.current}
            refreshKey={historyVersion}
            onOpen={openSavedSession}
          />
        </aside>
      </div>
      <details className="live-config-card realtime-consumers" onToggle={(event) => setConsumersOpen(event.currentTarget.open)}>
        <summary>Субтитры и внешние получатели</summary>
        <p className="muted">
          Каждый получатель работает независимо. Ошибка overlay, YouTube или
          webhook не останавливает распознавание и сохранение основного текста.
        </p>
        <div className="actions">
          <button
            type="button"
            onClick={openCaptionWindow}
          >
            Открыть окно субтитров
          </button>
        </div>
        <p className="muted">В OBS добавьте «Захват окна» и выберите открытое окно Studio.</p>
        {active && consumersOpen && (
          <form
            className="realtime-consumer-endpoints"
            aria-label="Адреса внешних получателей Live"
            autoComplete="off"
            onSubmit={(event) => event.preventDefault()}
          >
            <label>
              YouTube Live closed-caption ingestion URL
              <input
                type="password"
                name="youtube-caption-ingestion-url"
                autoComplete="new-password"
                value={youtubeEndpoint}
                disabled={running}
                placeholder="https://upload.youtube.com/closedcaption?..."
                onChange={(event) => setYoutubeEndpoint(event.target.value)}
              />
              <small>
                Адрес действует только в этой вкладке и не сохраняется в Studio.
              </small>
              {consumerStatus.youtube_live && (
                <span role="status">{consumerStatus.youtube_live}</span>
              )}
            </label>
            <label>
              HTTPS webhook
              <input
                type="password"
                name="live-webhook-endpoint"
                autoComplete="new-password"
                value={webhookEndpoint}
                disabled={running}
                placeholder="Разрешённый оператором HTTPS endpoint"
                onChange={(event) => setWebhookEndpoint(event.target.value)}
              />
              <small>
                Хост должен быть заранее добавлен оператором в allowlist Studio.
              </small>
              {consumerStatus.webhook && (
                <span role="status">{consumerStatus.webhook}</span>
              )}
            </label>
          </form>
        )}
      </details>

      {displayAudio && microphone && !running && (
        <p className="notice">
          В смешанном режиме Studio показывает уровни каждого источника и
          автоматически приглушает системный источник во время речи. Наушники
          дополнительно уменьшают эхо, но не требуются для диагностики.
        </p>
      )}
      </div>
      {overlayError && !focusedLiveView && <p role="status">Разрешите всплывающие окна для Studio и попробуйте снова.</p>}
      {recoveringConnection && !clearRequested && (
        <div className="notice live-connection-notice" role="status">
          <strong>Сбой соединения</strong>
          <span>{STATUS_LABELS.reconnecting}. Участки, которые не удастся восстановить, будут отмечены в тексте.</span>
        </div>
      )}
      {error && !clearRequested && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {exportNotice && !clearRequested && (
        <p className="notice" role="status">
          {exportNotice}
        </p>
      )}
      {draftStatus === "saving" && !clearRequested && (
        <p className="muted" role="status">Сохраняем временный Live-черновик…</p>
      )}
      {draftStatus === "saved" && !clearRequested && !running && (
        <p className="muted" role="status">
          Live-текст сохранён локально и в Studio до ручной очистки.
        </p>
      )}
      {draftStatus === "degraded" && !clearRequested && (
        <p className="error" role="alert">
          Не все копии Live-черновика подтверждены. Не закрывайте вкладку и
          скачайте текст при первой возможности.
        </p>
      )}
      {clearBoundaryPending && !clearRequested && <p className="notice" role="status">После очистки ждём разметку текущей реплики от провайдера. Studio покажет слова после границы очистки; для фразы без таймкодов граница не угадывается.</p>}

      {sourceUnavailable && !clearRequested && (
        <section className="live-transcript-card live-source-failure" aria-labelledby="live-source-failure">
          <h2 id="live-source-failure">Захват остановлен</h2>
          <p className="error" role="alert">{sourceError}</p>
        </section>
      )}
      {!exportFlow && !sourceUnavailable && !clearRequested && (
      <section className={`live-transcript-card${savedSessionOpen ? " live-saved-transcript" : ""}${running ? " live-active-transcript" : ""}`}>
        {savedSessionOpen ? (
          <header>
            <h2>Текст сессии</h2>
            {draftRef.current?.updated_at && <p className="muted"><time dateTime={draftRef.current.updated_at}>{new Date(draftRef.current.updated_at).toLocaleString("ru-RU")}</time></p>}
          </header>
        ) : <header className="split">
          <div>
            <h2>{running ? "Текст в реальном времени" : "Текст Live-транскрибации"}</h2>
            {running && !recoveringConnection && <p className="live-capture-status" role="status">
              {statusText}
            </p>}
            {!running && <p className="muted">
              Хранится до вашей ручной очистки. Не попадает в
              Google Docs, каталог, пакетную историю, аналитику или диагностику.
            </p>}
            <p className="muted" aria-label="Статистика live-сессии">
              Сессия: {running || elapsedSeconds > 0 ? formatElapsed(elapsedSeconds) : actionableDraftText ? "сохранённый текст" : "не запущена"} · Фрагментов:{" "}
              {segments.length} · Символов: {transcript.length}
            </p>
          </div>
        </header>}
        <div className="live-text-panels">
          <div className="live-confirmed-panel">
            <p className="live-confirmed-label">Подтверждённый текст</p>
            <div
              ref={committedRef}
              className="live-committed"
              aria-label="Подтверждённая транскрипция"
              aria-live="polite"
              onScroll={(event) => {
                const target = event.currentTarget;
                const distanceFromBottom =
                  target.scrollHeight - target.scrollTop - target.clientHeight;
                setFollowTranscript(distanceFromBottom <= 32);
              }}
            >
              {segments.length === 0 ? (
                <p className="muted">
                  Подтверждённых фрагментов пока нет.
                </p>
              ) : (
                segments.map((segment, index) => {
                  const metadata = segmentMetadata[index];
                  const from = metadata?.start_seconds;
                  const until = metadata?.end_seconds;
                  const showTimestamp = from !== undefined && (savedSessionOpen || running || metadata?.gap);
                  return (
                    <p className={metadata?.gap ? "live-gap-segment" : undefined} key={metadata?.id ?? `${index}-${segment.slice(0, 24)}`}>
                      {showTimestamp && <span className="live-segment-time">
                        {formatMediaTimestamp(from)}{metadata?.gap && until !== undefined ? `–${formatMediaTimestamp(until)} · Пропуск` : ""}
                        {metadata?.speaker !== undefined ? ` · Спикер ${metadata.speaker}` : ""}
                      </span>}
                      {from === undefined && metadata?.gap && <strong>Пропуск · </strong>}
                      {!showTimestamp && metadata?.speaker !== undefined && <strong>Спикер {metadata.speaker}: </strong>}
                      {segment}
                    </p>
                  );
                })
              )}
            </div>
          </div>
          {(!savedSessionOpen || partial) && (
          <div className="live-partial" aria-live="polite">
            <span>{savedSessionOpen ? "Неподтверждённый фрагмент" : "Предварительно"}</span>
            <p>{partial || "Речь появится здесь до подтверждения фрагмента."}</p>
          </div>
          )}
        </div>
        {!savedSessionOpen && (
          <div className="actions">
            <label>
              Формат скачивания
              <select aria-label="Формат скачивания Live" value={exportFormat} onChange={(event) => setExportFormat(event.target.value as LiveExportFormat)}>
                {LIVE_EXPORT_FORMATS.map((format) => <option key={format} value={format} disabled={(format === "srt" || format === "vtt") && Boolean(selectedExportTimingBlocker)}>{format.toUpperCase()}</option>)}
              </select>
            </label>
            {exportSessionChoice}
            <button
              type="button"
              aria-pressed={followTranscript}
              onClick={() => setFollowTranscript((current) => !current)}
            >
              Автопрокрутка: {followTranscript ? "вкл" : "выкл"}
            </button>
            <button
              type="button"
              disabled={!actionableDraftText}
              onClick={() => void copyTranscript()}
            >
              Копировать
            </button>
            <button
              type="button"
              disabled={!actionableDraftText || ((exportFormat === "srt" || exportFormat === "vtt") && Boolean(selectedExportTimingBlocker))}
              onClick={downloadTranscript}
            >
              Скачать .{exportFormat}
            </button>
            <button
              type="button"
              disabled={
                !actionableDraftText ||
                preparingStart || clearPending || status === "stopping" ||
                recoveryState === "loading"
              }
              ref={clearTriggerRef}
              onClick={openClearScreen}
            >
              Очистить
            </button>
          </div>
        )}
        {!savedSessionOpen && selectedExportSession && <p className="muted">Скачивается подтверждённый текст выбранной сессии. Неподтверждённый фрагмент остаётся в выгрузке всего сохранённого текста.</p>}
        {!savedSessionOpen && selectedExportTimingBlocker && (
          <p className="muted" role="status">{selectedExportTimingBlocker}</p>
        )}
        {running && audioMonitor}
        {savedSessionOpen && <p className="live-timing-summary"><span>Подтверждённые таймкоды</span>{timedExportUnavailable({ segments, metadata: segmentMetadata, partial }) ?? "Есть"}</p>}
      </section>
      )}
      {exportFlow && (
        <section className="live-transcript-card live-export-card" aria-labelledby="live-export-title">
          <h2 id="live-export-title">{exportFlow.file ? "Файл экспорта" : "Форматы"}</h2>
          {exportFlowError && <p className="error" role="alert">{exportFlowError}</p>}
          {exportFlow.file ? (
            <>
              <p className="live-export-option"><strong>{exportFlow.file.name}</strong><small>{LIVE_EXPORT_LABELS[exportFlow.file.format].name}</small></p>
              <p className="live-timing-summary"><span>Подтверждённые таймкоды</span>{exportTimingBlocker ?? "Есть"}</p>
            </>
          ) : LIVE_EXPORT_GROUPS.map((group) => (
            <fieldset className="live-export-group" key={group.title}>
              <legend>{group.title}</legend>
              {group.formats.map((format) => (
                <button type="button" className="live-export-option secondary" key={format}
                  disabled={(format === "srt" || format === "vtt") && Boolean(exportTimingBlocker)}
                  onClick={() => prepareExportFile(format)}>
                  <strong>{LIVE_EXPORT_LABELS[format].name}</strong><small>{LIVE_EXPORT_LABELS[format].description}</small>
                </button>
              ))}
              {group.title === "Субтитры" && exportTimingBlocker && <p className="muted">{exportTimingBlocker}</p>}
            </fieldset>
          ))}
        </section>
      )}
      {clearRequested && (
        <>
          <section className="live-transcript-card live-clear-card" aria-labelledby="live-clear-title" aria-busy={clearPending}>
            <h2 id="live-clear-title">Очистка выбранной сессии</h2>
            <p className="notice">Удалится текст этой сессии в текущей вкладке и сохранённых копиях.</p>
            {running && <label className="live-keep-capture">
              <input type="checkbox" checked={keepCaptureOpen} disabled={clearPending} onChange={(event) => setKeepCaptureOpen(event.target.checked)} />
              <span>Оставить захват открытым</span>
            </label>}
            {error && <p className="error" role="alert">{error}</p>}
          </section>
          <footer className="workspace-action-bar live-focused-actions">
            <button type="button" className="secondary" ref={clearBackRef} disabled={clearPending} onClick={() => { setError(""); setClearRequested(false); }}>Назад</button>
            <button type="button" className="danger" disabled={clearPending || !actionableDraftText} onClick={() => void clearTranscript(running && !keepCaptureOpen)}>
              {clearPending ? "Очищаем…" : "Очистить сессию"}
            </button>
          </footer>
        </>
      )}

      <div className="live-workspace-content" hidden={focusedLiveView}>
      <details className="live-boundaries technical-details">
        <summary>Технические ограничения и восстановление</summary>
        <ul>
          <li>
            При временном разрыве связи Studio автоматически пытается
            восстановить соединение и передать ещё не отправленный звук из
            ограниченного буфера. Невосстановленные участки отмечаются как
            пропуски. Если восстановление не удалось, запустите новую сессию.
          </li>
          <li>
            Обновление или закрытие текущей вкладки останавливает захват.
            После повторного входа можно восстановить последний черновик, но
            звук и сама Live-сессия не возобновляются.
          </li>
          <li>
            Пока идёт сессия или есть текст, браузер предупреждает
            перед обновлением или закрытием вкладки.
          </li>
          <li>
            Другие вкладки не продолжают захват звука; владелец аккаунта может
            восстановить последний временный черновик.
          </li>
        </ul>
      </details>
      <footer className="workspace-action-bar live-actions">
        {running
          ? <button type="button" onClick={openCaptionWindow}>Открыть окно субтитров</button>
          : onOpenBatch && <button type="button" onClick={onOpenBatch}>К расшифровке</button>}
        <button className="primary" type="button" hidden={running} disabled={startDisabled} ref={startButtonRef} onClick={() => void start()}>
          Начать
        </button>
        <button className="danger" ref={stopButtonRef} type="button" hidden={!running} disabled={!running || clearPending} onClick={stop}>
          Остановить
        </button>
      </footer>
      </div>
      {savedSessionOpen && !exportFlow && !clearRequested && (
        <footer className="workspace-action-bar live-focused-actions live-saved-actions">
          <button type="button" className="secondary" onClick={() => { setSavedSessionOpen(false); setExportNotice(""); }}>К настройкам расшифровки</button>
          {exportSessionChoice}
          <button type="button" className="secondary" disabled={!actionableDraftText} onClick={() => void copyTranscript()}>Копировать</button>
          <button type="button" className="secondary" ref={clearTriggerRef} disabled={!actionableDraftText || clearPending || recoveryState === "loading"} onClick={openClearScreen}>Очистить сессию</button>
          <button type="button" className="primary" disabled={!actionableDraftText || clearPending} onClick={openExportFlow}>Экспортировать</button>
        </footer>
      )}
      {sourceUnavailable && !clearRequested && (
        <footer className="workspace-action-bar live-focused-actions">
          {actionableDraftText && <button type="button" className="secondary" onClick={() => {
            setSourceError("");
            setSavedSessionOpen(true);
          }}>К сохранённому тексту</button>}
          <button type="button" className="primary" onClick={() => setSourceError("")}>Выбрать источник</button>
        </footer>
      )}
      {exportFlow && (
        <footer className="workspace-action-bar live-focused-actions">
          {exportFlow.file && <button type="button" className="secondary" onClick={() => { setExportFlow({ input: exportFlow.input }); setExportFlowError(""); }}>Выбрать другой формат</button>}
          <button type="button" className="secondary" onClick={() => { setExportFlow(null); setExportFlowError(""); }}>К тексту</button>
          {exportFlow.file && <button type="button" className="primary" onClick={() => {
            const file = exportFlow.file;
            if (file) downloadExportFile(file.blob, file.name);
          }}>Скачать файл</button>}
        </footer>
      )}
    </section>
  );
}
