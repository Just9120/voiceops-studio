import { createContext, useContext, useEffect, useState } from "react";
import { api, ApiError } from "./apiClient";
import { formatDiagnosticsTime } from "./diagnosticsTime";
import { isIsoDate } from "./responseGuards";
import "./jobStageHistory.css";

const admin = createContext(false);
export const StageHistoryAccess = admin.Provider;

const labels = {
  queue: "В очереди", source_check: "Проверка источника и доступа", source_fetch: "Получение исходника",
  scratch_copy: "Копирование в рабочую папку", output_commit: "Фиксация результата", media_probe: "Проверка медиа",
  audio_extract: "Извлечение аудио", media_analysis: "Анализ аудио",
  media_transform: "Преобразование", provider_transfer: "Передача провайдеру",
  provider_request: "Запрос STT (передача и ожидание)", provider_wait: "Ожидание STT",
  assembly: "Сборка результата", output_save: "Сохранение файла или документа",
};
const statuses = {
  running: "В работе", completed: "Готово", cancelled: "Отменено", failed: "Ошибка",
  interrupted: "Прервано", skipped: "Пропущено", reused: "Использован готовый результат",
};
type Request = { jobId: string; kind: "transcription" | "audio_preparation" };
type Interval = {
  id: string; stage: keyof typeof labels; status: keyof typeof statuses;
  started_at: string; duration_ms: number | null; generation: number;
  attempt: number | null; source_id: string | null; part_index: number | null; error_code: string | null;
};
type History = { stages: Interval[]; truncated: boolean };

function counter(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function valid(value: unknown, request: Request): value is History {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return data.kind === request.kind && data.job_id === request.jobId &&
    typeof data.truncated === "boolean" && Array.isArray(data.stages) && data.stages.length <= 200 &&
    data.stages.every((row) => row && typeof row.id === "string" &&
      typeof row.stage === "string" && Object.hasOwn(labels, row.stage) &&
      typeof row.status === "string" && Object.hasOwn(statuses, row.status) &&
      isIsoDate(row.started_at) && counter(row.generation) &&
      [row.attempt, row.part_index, row.duration_ms].every(n => n === null || counter(n)) &&
      (row.source_id === null || (typeof row.source_id === "string" && /^[a-f0-9-]{36}$/i.test(row.source_id))) &&
      (row.error_code === null || (typeof row.error_code === "string" && /^[a-z0-9_]{1,120}$/i.test(row.error_code))));
}

function duration(ms: number | null) {
  if (ms === null) return "Время не определено";
  if (ms < 1000) return ms + " мс";
  const seconds = ((ms % 60000) / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 3 });
  return (ms >= 60000 ? Math.floor(ms / 60000) + " мин " : "") + seconds + " с";
}

function Intervals({ jobId, kind }: Request) {
  const [state, setState] = useState<History | string | null>(null);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 15000);
    let active = true;
    const query = new URLSearchParams({ job_id: jobId, kind, limit: "200" });
    api<unknown>("/diagnostics/job-stages?" + query, { signal: controller.signal })
      .then(data => {
        if (!valid(data, { jobId, kind })) throw new Error("invalid_history");
        if (active) setState(data);
      })
      .catch(error => {
        if (active) setState(error instanceof ApiError && [403, 404].includes(error.status)
          ? "Данные задания недоступны." : "Не удалось загрузить этапы.");
      }).finally(() => window.clearTimeout(timeout));
    return () => { active = false; window.clearTimeout(timeout); controller.abort(); };
  }, [jobId, kind, revision]);

  if (!state) return <p role="status">Загружаем этапы…</p>;
  return <>
    <button type="button" onClick={() => { setState(null); refresh(r => r + 1); }}>
      {typeof state === "string" ? "Повторить" : "Обновить этапы"}
    </button>
    {typeof state === "string" ? <p role="alert">{state}</p> : !state.stages.length
      ? <p>Нет сохранённых измерений. Задание могло завершиться до начала сбора или записи уже удалены.</p>
      : <>
        <p className="muted">Интервалы могут пересекаться. Их сумма не равна общему времени задания.</p>
        {state.truncated && <p>Показаны последние {state.stages.length} этапов.</p>}
        <ol>{state.stages.map(row => <li key={row.id}>
          <div><strong>{labels[row.stage]}</strong><b>{duration(row.duration_ms)}</b></div>
          <span>{statuses[row.status]} · {formatDiagnosticsTime(row.started_at)}</span>
          <small>Запуск {row.generation}{row.attempt !== null && " · Попытка " + row.attempt}
            {row.source_id && " · Источник " + row.source_id.slice(0, 8)}
            {row.part_index !== null && " · Часть " + (row.part_index + 1)}</small>
          {row.error_code && <code>{row.error_code}</code>}
        </li>)}</ol>
      </>}
  </>;
}

export function JobStageHistory(props: Request) {
  const allowed = useContext(admin);
  const [open, setOpen] = useState(false);
  if (!allowed) return null;
  return <details className="job-stage-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>Время и ошибки этапов</summary>
    {open && <Intervals key={props.kind + props.jobId} {...props} />}
  </details>;
}
