import { useRef, useState } from "react";
import { AudioWaveform } from "./AudioWaveform";
import { formatAudioDuration } from "./formatters";
import { SelectionField, type SelectionOption } from "./SelectionField";

export type AudioTrim = { trim_start_seconds?: number; trim_end_seconds?: number | null; output_format?: string };

function parseBoundary(input: string): number {
  const normalized = input.trim().replace(",", ".");
  if (/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(normalized)) return Number(normalized);
  const parts = normalized.split(":");
  if ((parts.length !== 2 && parts.length !== 3) ||
      parts.slice(0, -1).some((part) => !/^\d+$/.test(part)) ||
      !/^\d{1,2}(?:\.\d+)?$/.test(parts.at(-1) ?? "")) return NaN;
  const [hours, minutes, seconds] = (parts.length === 2 ? ["0", ...parts] : parts).map(Number);
  if (seconds >= 60 || (parts.length === 3 && minutes >= 60)) return NaN;
  return hours * 3600 + minutes * 60 + seconds;
}

export function formatAudioTrimBoundary(value: number): string {
  const roundTrip = Math.round(value * 100);
  if (Math.abs(roundTrip / 100 - value) > 1e-7) return String(value);
  const seconds = Math.floor(roundTrip / 100);
  const fraction = roundTrip % 100;
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
  return fraction ? `${time}.${String(fraction).padStart(2, "0")}` : time;
}

export function AudioTrimEditor({ duration, visual, options, disabled, onSave, onDirtyChange, local = false }: {
  duration: number; visual: unknown; options: AudioTrim; disabled: boolean;
  onSave: (value: { start_seconds: number; end_seconds: number | null; output_format: string }) => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  local?: boolean;
}) {
  const initialStart = options.trim_start_seconds ?? 0;
  const initialEnd = options.trim_end_seconds ?? duration;
  const [start, setStart] = useState(formatAudioTrimBoundary(initialStart));
  const [end, setEnd] = useState(formatAudioTrimBoundary(initialEnd));
  const [format, setFormat] = useState(options.output_format ?? "wav");
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState("");
  const timeline = useRef<HTMLDivElement>(null);
  const a = parseBoundary(start), b = parseBoundary(end);
  const valid = start.trim() !== "" && end.trim() !== "" && Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b <= duration && b > a;
  const trimmed = a !== 0 || b !== duration;
  const isDirty = (left: string, right: string, nextFormat: string) => {
    const first = parseBoundary(left), last = parseBoundary(right);
    return !left.trim() || !right.trim() || !Number.isFinite(first) || !Number.isFinite(last)
      || first < 0 || last > duration || last <= first || first !== initialStart || last !== initialEnd
      || nextFormat !== (options.output_format ?? "wav");
  };
  const dirty = !!isDirty(start, end, format);
  const change = (boundary: "start" | "end", value: string) => {
    (boundary === "start" ? setStart : setEnd)(value);
    onDirtyChange(!!isDirty(boundary === "start" ? value : start, boundary === "end" ? value : end, format)); setError("");
  };
  function zoomBoundary(value: number) {
    setZoom((current) => current < 4 ? 4 : Math.min(16, current * 2));
    requestAnimationFrame(() => {
      const ruler = timeline.current;
      if (ruler && duration > 0) {
        ruler.scrollLeft = (value / duration) * ruler.scrollWidth - ruler.clientWidth / 2;
      }
    });
  }

  async function save() {
    if (!valid || (trimmed && format === "copy")) return;
    setError("");
    try { await onSave({ start_seconds: a, end_seconds: b === duration ? null : b, output_format: format }); onDirtyChange(false); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Не удалось сохранить границы. Повторите попытку."); }
  }
  return <fieldset className="audio-trim-editor" disabled={disabled}>
    <legend>Обрезка аудио</legend>
    <p className="muted">Оставьте один участок на исходной шкале, до сокращения пауз. Исходники сохранятся. {local ? "Примените границы: плеер ниже будет воспроизводить новый результат. Локальный формат — WAV." : "После изменения примените границы; затем можно прослушать первые 30 секунд выбранного результата."}</p>
    <div className="audio-trim-workbench">
      <div className="audio-trim-main">
        <div className="audio-trim-scroll" ref={timeline} tabIndex={0} role="region" aria-label="Шкала обрезки, прокрутка по времени">
          <div style={{ width: `${zoom * 100}%` }}>
            <AudioWaveform visual={visual} before={duration} after={valid ? b - a : duration} selection={valid ? [a, b] : undefined}
              controls={<div className="audio-trim-handles">
                <input aria-label="Начало выделения" title="Перетащите начало выделения" type="range" min="0" max={duration} step="0.01"
                  value={Number.isFinite(a) ? a : 0} aria-valuetext={formatAudioDuration(a)}
                  onChange={(e) => change("start", formatAudioTrimBoundary(Number(e.target.value)))} />
                <input aria-label="Конец выделения" title="Перетащите конец выделения" type="range" min="0" max={duration} step="0.01"
                  value={Number.isFinite(b) ? b : duration} aria-valuetext={formatAudioDuration(b)}
                  onChange={(e) => change("end", formatAudioTrimBoundary(Number(e.target.value)))} />
              </div>} />
          </div>
        </div>
        <div className="audio-trim-boundaries">
          <label>Начало<input value={start} onChange={(e) => change("start", e.target.value)} aria-invalid={!valid} /></label>
          <label>Конец<input value={end} onChange={(e) => change("end", e.target.value)} aria-invalid={!valid} /></label>
        </div>
        <p className="muted">Введите время в чч:мм:сс или в секундах.</p>
        <div className="actions">
          <button type="button" disabled={!valid} onClick={() => zoomBoundary(a)}>Увеличить начало</button>
          <button type="button" disabled={!valid} onClick={() => zoomBoundary(b)}>Увеличить конец</button>
        </div>
      </div>
      <aside className="audio-trim-settings" aria-label="Параметры фрагмента">
        <p aria-live="polite">{valid ? `Выбрано: ${formatAudioDuration(a)}–${formatAudioDuration(b)} · ${formatAudioDuration(b - a)}` : "Укажите начало и конец внутри записи. Конец должен быть позже начала."}</p>
        <SelectionField label="Формат результата" title="Формат фрагмента" value={format} disabled={disabled}
          options={[
            { value: "wav", label: "WAV" },
            ...(!local ? [{ value: "flac", label: "FLAC" }] : []),
            ...(!local && options.output_format === "copy" ? [{ value: "copy", label: "Исходный формат, без обрезки" }] : []),
          ] satisfies SelectionOption[]}
          onChange={(value) => { setFormat(value); onDirtyChange(!!isDirty(start, end, value)); }} />
        <label>Масштаб шкалы<select value={zoom} onChange={(e) => setZoom(Number(e.target.value))}>
          {[1, 2, 4, 8, 16].map((value) => <option key={value} value={value}>{value}×</option>)}
        </select></label>
        <button type="button" onClick={() => {
          setStart(formatAudioTrimBoundary(0)); setEnd(formatAudioTrimBoundary(duration)); setError("");
          onDirtyChange(!!isDirty("0", String(duration), format));
        }}>Выделить всю запись</button>
      </aside>
    </div>
    {trimmed && format === "copy" && <p role="alert">Для точных границ выберите WAV или FLAC. Формат не изменится автоматически.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="actions">
      <button className="primary" type="button" disabled={!dirty || !valid || (trimmed && format === "copy")} onClick={() => void save()}>
        Применить границы
      </button>
    </div>
    {dirty && <p className="muted">Изменения ещё не применены. Запуск обработки станет доступен после сохранения границ.</p>}
  </fieldset>;
}
