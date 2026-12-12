import { useEffect, useRef, useState } from "react";
import { api, mutateWithCsrfRetry } from "./apiClient";
import { ActionMenu } from "./ActionMenu";
import { ConfirmClearDialog } from "./ConfirmClearDialog";
import {
  cancelLatestRequests,
  LATEST_REQUEST_CANCEL_REASON,
  settleLatestRequest,
} from "./latestRequest";
import {
  parseTranscriptionAnalytics,
  type AnalyticsDurationSummary,
  type TranscriptionAnalytics,
} from "./transcriptionAnalyticsModel";

type AnalyticsState = {
  status: "idle" | "loading" | "ready" | "error";
  data: TranscriptionAnalytics | null;
};

type AnalyticsLoader = (
  projectId: string,
  signal?: AbortSignal,
) => Promise<unknown>;

const EMPTY_STATE: AnalyticsState = { status: "idle", data: null };
const ANALYTICS_REQUEST_TIMEOUT_MS = 15_000;

function requestTranscriptionAnalytics(
  projectId: string,
  signal?: AbortSignal,
  recent = false,
) {
  const windowQuery = recent ? "&window_days=30" : "";
  return api<unknown>(`/projects/${projectId}/transcription-analytics?include_local=true${windowQuery}`, {
    signal,
    ignoredAbortReason: LATEST_REQUEST_CANCEL_REASON,
  });
}

const OUTCOME_LABELS: Array<
  [keyof TranscriptionAnalytics["outcomes"], string]
> = [
  ["queued", "В очереди"],
  ["processing", "В обработке"],
  ["completed", "Готово"],
  ["failed", "Ошибки"],
  ["cancelled", "Отменено"],
];

const DURATION_LABELS: Array<
  [keyof TranscriptionAnalytics["durations"], string]
> = [
  ["queue", "Ожидание в очереди"],
  ["processing", "Обработка задачи"],
  ["provider_processing", "Распознавание речи"],
  ["post_provider_output", "После распознавания до результата"],
];

function formatDuration(value: number | null) {
  if (value === null) return "Нет данных";
  const seconds = Math.round(value);
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60)
    return remainingSeconds > 0
      ? `${minutes} мин ${remainingSeconds} с`
      : `${minutes} мин`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0
    ? `${hours} ч ${remainingMinutes} мин`
    : `${hours} ч`;
}

function formatSuccessPercentage(value: number | null) {
  return value === null
    ? "Нет завершённых исходов"
    : `${value.toLocaleString("ru-RU", {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      })}%`;
}

function formatProviderCost(value: string) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return "Нет данных";
  if (numeric > 0 && numeric < 0.01) return "< 0,01 USD";
  return `${numeric.toLocaleString("ru-RU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} USD`;
}

function DurationCard({
  label,
  summary,
}: {
  label: string;
  summary: AnalyticsDurationSummary;
}) {
  return (
    <article className="analytics-metric">
      <span className="muted">{label}</span>
      <strong>Среднее: {formatDuration(summary.average_seconds)}</strong>
      {summary.sample_count > 0 ? (
        <small>
          Медиана {formatDuration(summary.p50_seconds)} · p95{" "}
          {formatDuration(summary.p95_seconds)} · замеров {summary.sample_count}
        </small>
      ) : (
        <small>Появится после завершённых этапов обработки.</small>
      )}
    </article>
  );
}

export function HistoryAnalytics({
  projectId,
  csrf,
  onCsrf,
  detailOpen,
  onDetailOpen,
}: {
  projectId: string;
  csrf: string;
  onCsrf: (csrf: string) => void;
  detailOpen: boolean;
  onDetailOpen: (detailOpen: boolean) => void;
}) {
  const [state, setState] = useState<AnalyticsState>(EMPTY_STATE);
  const [attempt, setAttempt] = useState(0);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const detailsButton = useRef<HTMLButtonElement>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!summaryOpen) return;
    const request = new AbortController();
    const timeout = window.setTimeout(() => request.abort(), ANALYTICS_REQUEST_TIMEOUT_MS);
    let cancelled = false;
    setState((current) => ({ status: "loading", data: current.data }));
    void requestTranscriptionAnalytics(projectId, request.signal, true)
      .then((result) => {
        const data = parseTranscriptionAnalytics(result);
        if (data?.scope !== "project_last_30_days") throw new Error("invalid_analytics_window");
        if (!cancelled) setState({ status: "ready", data });
      })
      .catch(() => {
        if (!cancelled) setState((current) => ({ status: "error", data: current.data }));
      })
      .finally(() => window.clearTimeout(timeout));
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      request.abort(LATEST_REQUEST_CANCEL_REASON);
    };
  }, [projectId, attempt, summaryOpen]);

  useEffect(() => {
    if (detailOpen) detailTitle.current?.focus();
  }, [detailOpen]);

  const stats = state.data;
  return (
    <div className="transcription-analytics history-analytics">
      <section className="card history-analytics-card" aria-labelledby="history-analytics-title" hidden={detailOpen}>
        <div className="history-analytics-heading">
          <h2 id="history-analytics-title">Аналитика расшифровок</h2>
          <button type="button" className="secondary" aria-expanded={summaryOpen} aria-controls="history-analytics-summary"
            onClick={() => setSummaryOpen((open) => !open)}>{summaryOpen ? "Свернуть" : "Показать"}</button>
        </div>
        <div id="history-analytics-summary" className="history-analytics-summary" hidden={!summaryOpen}>
          <p className="muted">За 30 дней</p>
          {state.status === "loading" && !stats && <p role="status">Загружаем сводку…</p>}
          {state.status === "error" && (
            <div className="notice" role="status">
              <p>{stats ? "Не удалось обновить сводку. Показаны последние данные." : "Не удалось загрузить сводку."}</p>
              <button type="button" className="secondary" onClick={() => setAttempt((value) => value + 1)}>Повторить</button>
            </div>
          )}
          {stats && (stats.totals.jobs === 0
            ? <p role="status">За последние 30 дней расшифровок нет.</p>
            : <dl className="history-analytics-metrics">
                <div><dt>Расшифровки</dt><dd>{stats.totals.jobs}</dd></div>
                <div><dt>Завершены успешно</dt><dd>{stats.success.successful_jobs} · {formatSuccessPercentage(stats.success.percentage)}</dd></div>
                <div><dt>Среднее время распознавания</dt><dd>{formatDuration(stats.durations.provider_processing.average_seconds)}</dd></div>
              </dl>)}
          <button type="button" className="secondary" ref={detailsButton} onClick={() => onDetailOpen(true)}>
            Открыть подробную аналитику
          </button>
        </div>
      </section>
      {detailOpen && (
        <section className="card" aria-labelledby="history-analytics-detail-title">
          <div className="history-analytics-heading">
            <h2 id="history-analytics-detail-title" tabIndex={-1} ref={detailTitle}>Аналитика расшифровок</h2>
            <button type="button" className="secondary" onClick={() => {
              onDetailOpen(false);
              window.requestAnimationFrame(() => detailsButton.current?.focus());
            }}>К истории</button>
          </div>
          <TranscriptionAnalyticsPanel projectId={projectId} csrf={csrf} onCsrf={onCsrf}
            standalone onCleared={() => setAttempt((value) => value + 1)} />
        </section>
      )}
    </div>
  );
}

export function TranscriptionAnalyticsPanel({
  projectId,
  csrf = "",
  onCsrf = () => undefined,
  loadAnalytics = requestTranscriptionAnalytics,
  standalone = false,
  onCleared,
}: {
  projectId: string;
  csrf?: string;
  onCsrf?: (csrf: string) => void;
  loadAnalytics?: AnalyticsLoader;
  standalone?: boolean;
  onCleared?: () => void;
}) {
  const [state, setState] = useState<AnalyticsState>(EMPTY_STATE);
  const requestEpochsRef = useRef(new Map<string, number>());
  const requestControllersRef = useRef(new Map<string, AbortController>());
  const [clearOpen, setClearOpen] = useState(false);
  const [clearPending, setClearPending] = useState(false);
  const [clearMessage, setClearMessage] = useState("");
  const clearPendingRef = useRef(false);

  useEffect(() => {
    cancelLatestRequests(
      requestEpochsRef.current,
      requestControllersRef.current,
    );
    setState(EMPTY_STATE);
    if (standalone) void load();
    return () => {
      cancelLatestRequests(
        requestEpochsRef.current,
        requestControllersRef.current,
      );
    };
  }, [projectId, standalone]);

  async function load() {
    setState((current) => ({
      status: "loading",
      data: current.data,
    }));
    await settleLatestRequest(
      requestEpochsRef.current,
      "transcription-analytics",
      async (signal) => {
        const parsed = parseTranscriptionAnalytics(
          await loadAnalytics(projectId, signal),
        );
        if (!parsed) {
          throw new Error("invalid_transcription_analytics_response");
        }
        return parsed;
      },
      (parsed) => setState({ status: "ready", data: parsed }),
      () =>
        setState((current) => ({ status: "error", data: current.data })),
      {
        controllers: requestControllersRef.current,
        timeoutMs: ANALYTICS_REQUEST_TIMEOUT_MS,
      },
    );
  }

  async function clearAnalytics() {
    if (clearPendingRef.current) return;
    clearPendingRef.current = true;
    setClearPending(true);
    setClearMessage("");
    try {
      const result = await mutateWithCsrfRetry<unknown>(
        `/projects/${projectId}/transcription-analytics/clear`,
        csrf,
        onCsrf,
        {
          method: "POST",
          body: JSON.stringify({ confirm_clear: true }),
        },
      );
      if (!isClearResponse(result)) throw new Error("invalid_clear_response");
      onCleared?.();
      setClearOpen(false);
      setState(EMPTY_STATE);
      setClearMessage("Аналитика очищена. Новые метрики считаются с этого момента.");
      await load();
    } catch {
      setClearMessage("Не удалось очистить аналитику. Повторите попытку.");
    } finally {
      clearPendingRef.current = false;
      setClearPending(false);
    }
  }

  const analytics = state.data;
  const content = (
    <>
      <div className="analytics-content">
        <div className="analytics-heading">
          <p className="muted">
            {analytics?.scope === "project_since_reset"
              ? "Агрегаты с момента последней очистки"
              : "Агрегаты за всё время проекта"}{" "}
            без текстов транскриптов и приватных идентификаторов.
          </p>
          <div className="analytics-toolbar">
            <button
              className="secondary"
              disabled={state.status === "loading"}
              onClick={() => void load()}
              type="button"
            >
              {state.status === "loading" ? "Обновляем…" : "Обновить"}
            </button>
            <ActionMenu label="Действия аналитики" disabled={clearPending} items={[{
              id: "clear", label: "Очистить аналитику", danger: true,
              onSelect: () => {
                setClearMessage("");
                setClearOpen(true);
              },
            }]} />
          </div>
        </div>
        {clearMessage && !clearOpen && <p role="status" className="notice">{clearMessage}</p>}
        {state.status === "loading" && !analytics && (
          <p role="status">Загрузка аналитики…</p>
        )}
        {state.status === "error" && !analytics && (
          <p className="notice">
            Аналитика временно недоступна. Попробуйте обновить позднее.
          </p>
        )}
        {state.status === "error" && analytics && (
          <p className="notice">
            Не удалось обновить данные; показана последняя подтверждённая
            версия.
          </p>
        )}
        {analytics && (
          <>
            <div className="analytics-total-grid">
              <article>
                <span>Задачи</span>
                <strong>{analytics.totals.jobs}</strong>
              </article>
              <article>
                <span>Источники</span>
                <strong>{analytics.totals.sources}</strong>
              </article>
              <article>
                <span>Результаты</span>
                <strong>{analytics.totals.outputs}</strong>
              </article>
            </div>

            <section aria-label="Исходы транскрибаций">
              <h3>Исходы</h3>
              <article
                className="analytics-success"
                aria-label="Успешность транскрибаций"
              >
                <strong>
                  Успешность: {formatSuccessPercentage(analytics.success.percentage)}
                </strong>
                {analytics.success.terminal_jobs > 0 && (
                  <small>
                    Успешно {analytics.success.successful_jobs} из{" "}
                    {analytics.success.terminal_jobs} завершённых исходов.
                  </small>
                )}
              </article>
              <div className="analytics-outcomes">
                {OUTCOME_LABELS.map(([key, label]) => (
                  <span key={key}>
                    {label} <b>{analytics.outcomes[key]}</b>
                  </span>
                ))}
              </div>
            </section>

            <details className="analytics-breakdown" aria-label="Выбранные настройки транскрибаций">
              <summary>Настройки</summary>
              <div className="analytics-config-grid">
                <article>
                  <b>Провайдер и модель</b>
                  <span>
                    ElevenLabs · scribe_v2{" "}
                    {analytics.configuration.provider_model.elevenlabs_scribe_v2}
                  </span>
                  {(analytics.configuration.provider_model.yandex_general ?? 0) > 0 && <span>Yandex SpeechKit · general {analytics.configuration.provider_model.yandex_general}</span>}
                  {(analytics.configuration.provider_model.yandex_deferred_general ?? 0) > 0 && <span>Yandex SpeechKit · deferred-general {analytics.configuration.provider_model.yandex_deferred_general}</span>}
                  {([['mistral_voxtral_small_transcribe_3', 'Mistral · Voxtral Small Transcribe 3'], ['gemini_35_transcribe', 'Google · Gemini 3.5 Transcribe'], ['tbank_default', 'Т-Банк · VoiceKit'], ['nemotron_35_transcribe_local', 'Локально · NVIDIA Nemotron 3.5'], ['parakeet_tdt_v3_local', 'Локально · NVIDIA Parakeet TDT v3']] as const).map(([key, label]) => (analytics.configuration.provider_model[key] ?? 0) > 0 && <span key={key}>{label} {analytics.configuration.provider_model[key]}</span>)}
                  {analytics.configuration.provider_model.unknown > 0 && (
                    <small>
                      Не определено:{" "}
                      {analytics.configuration.provider_model.unknown}
                    </small>
                  )}
                </article>
                <article>
                  <b>Язык</b>
                  <span>
                    Русский {analytics.configuration.language_mode.ru} ·
                    английский {analytics.configuration.language_mode.en} ·
                    автоопределение{" "}
                    {analytics.configuration.language_mode.detect}
                  </span>
                  {analytics.configuration.language_mode.other > 0 && (
                    <small>
                      Другой режим:{" "}
                      {analytics.configuration.language_mode.other}
                    </small>
                  )}
                </article>
                <article>
                  <b>Спикеры</b>
                  <span>
                    Разделение включено{" "}
                    {analytics.configuration.diarization.enabled} · выключено{" "}
                    {analytics.configuration.diarization.disabled}
                  </span>
                </article>
              </div>
            </details>

            <details className="analytics-breakdown" aria-label="Длительности этапов транскрибаций">
              <summary>Длительность этапов</summary>
              <div className="analytics-duration-grid">
                {DURATION_LABELS.map(([key, label]) => (
                  <DurationCard
                    key={key}
                    label={label}
                    summary={analytics.durations[key]}
                  />
                ))}
              </div>
              <p className="muted analytics-footnote">
                Последний интервал объединяет слияние частей и создание
                результата в выбранном хранилище. Незавершённые этапы в статистику не
                входят.
              </p>
              <details className="analytics-glossary">
                <summary>Как читать метрики длительности</summary>
                <dl>
                  <div>
                    <dt>Среднее</dt>
                    <dd>
                      Сумма длительностей, разделённая на число замеров. Долгие
                      задачи могут заметно увеличить значение.
                    </dd>
                  </div>
                  <div>
                    <dt>Медиана</dt>
                    <dd>
                      Половина замеров короче этого значения, половина —
                      длиннее.
                    </dd>
                  </div>
                  <div>
                    <dt>p95</dt>
                    <dd>
                      95% замеров завершились не дольше этого времени. Это не
                      максимальная длительность.
                    </dd>
                  </div>
                  <div>
                    <dt>Замеры</dt>
                    <dd>
                      Количество завершённых интервалов конкретного этапа,
                      вошедших в расчёт.
                    </dd>
                  </div>
                </dl>
              </details>
            </details>

            <details className="analytics-breakdown" aria-label="Расход по всем STT-провайдерам">
              <summary>Расход по всем STT-провайдерам</summary>
              <div className="analytics-total-grid">
                <article>
                  <span>Подтверждённо отправлено</span>
                  <strong>
                    {formatDuration(
                      analytics.usage_cost.confirmed_billed_duration_seconds,
                    )}
                  </strong>
                </article>
                <article>
                  <span>Стоимость по тарифу</span>
                  <strong>
                    {formatProviderCost(
                      analytics.usage_cost.confirmed_provider_cost,
                    )}
                  </strong>
                  <details><summary>Точное значение стоимости</summary>{analytics.usage_cost.confirmed_provider_cost} USD</details>
                </article>
                <article>
                  <span>Полный учёт</span>
                  <strong>{analytics.usage_cost.complete_jobs}</strong>
                </article>
              </div>
              <p className="muted analytics-footnote">
                Сводка включает подтверждённую длительность и расчётную стоимость
                по сохранённым тарифам всех провайдеров в выбранном периоде.
                Фактические списания после подписки или квоты смотрите в подключениях провайдеров.
              </p>
              {(analytics.usage_cost.uncertain_jobs > 0 ||
                analytics.usage_cost.unavailable_jobs > 0) && (
                <p className="notice" role="status">
                  Неподтверждённый исход: {analytics.usage_cost.uncertain_jobs} ·
                  без подтверждённой стоимости API: {analytics.usage_cost.unavailable_jobs}.
                  Неподтверждённая часть не добавлена к сумме; уже подтверждённые
                  части таких задач учтены.
                </p>
              )}
            </details>
          </>
        )}

      </div>
      {clearOpen && (
        <ConfirmClearDialog
          title="Очистить аналитику?"
          description="Существующие транскрипции, результаты и документы не удаляются. Сводка начнёт считаться заново с момента очистки."
          pending={clearPending}
          error={clearMessage || undefined}
          onConfirm={() => void clearAnalytics()}
          onCancel={() => setClearOpen(false)}
        />
      )}
    </>
  );
  if (standalone) return content;
  return (
    <details className="transcription-analytics compact-analytics" onToggle={(event) => {
      if (event.currentTarget.open && state.status === "idle") void load();
    }}>
      <summary>Аналитика транскрибаций</summary>
      {content}
    </details>
  );
}

function isClearResponse(value: unknown): value is {
  ok: true;
  reset_at: string;
  hidden_job_count: number;
} {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.ok === true &&
    typeof candidate.reset_at === "string" &&
    Number.isFinite(Date.parse(candidate.reset_at)) &&
    typeof candidate.hidden_job_count === "number" &&
    Number.isInteger(candidate.hidden_job_count) &&
    candidate.hidden_job_count >= 0
  );
}
