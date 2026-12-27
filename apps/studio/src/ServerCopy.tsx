import { useState } from "react";
import { mutateWithCsrfRetry } from "./apiClient";

export function retentionPolicy(auto: boolean, days: number) {
  return auto ? { auto_delete_after_result: true } : { auto_delete_after_result: false, retention_days: days };
}

export function RetentionControl({ auto, setAuto, days, setDays, disabled, audio, legacy, focusRef }: {
  auto: boolean; setAuto: (value: boolean) => void; days: number; setDays: (value: number) => void;
  disabled: boolean; audio?: boolean; legacy?: boolean; focusRef?: React.Ref<HTMLInputElement>;
}) {
  return <fieldset disabled={disabled} className="server-copy-options">
    <legend>Копия в Studio</legend>
    {!legacy && <label><input type="checkbox" ref={focusRef} checked={auto} onChange={event => setAuto(event.target.checked)} />
      Удалять {audio ? "после подтверждённого сохранения результата" : "после создания всех полных документов"}</label>}
    {!auto && <label>{audio ? "Хранить исходники аудио" : "Хранить копию"}
      <select value={days} onChange={event => setDays(Number(event.target.value))}>
        <option value="3">3 дня</option><option value="7">7 дней</option><option value="30">30 дней</option>
      </select></label>}
    <p className="muted">{auto && (audio ? "Без подтверждения записи файла или сохранения в Google Drive — 3 дня. " : "При ошибке или прерывании — 3 дня. ")}
      Срок начинается после завершения загрузки. Исходник на устройстве сохранится.</p>
  </fieldset>;
}

const states = { stored: "хранится", deferred: "удаление отложено", pending: "ожидает очистки", failed: "не удалось удалить", removed: "удалена", unavailable: "недоступна" };
export type CopyState = { status: keyof typeof states; expires_at: string | null; removed_at: string | null;
  reason: string | null; retry_available: boolean; policy: "after_result" | "fixed" | "legacy" };
const reasons: Record<string, string> = {
  awaiting_result: "Ожидаем все полные документы или подтверждение сохранения аудио",
  another_operation_uses_source: "Исходник нужен другой операции",
  transcription_in_progress: "Продолжается транскрибация",
  audio_processing_in_progress: "Продолжается подготовка аудио",
  retention_expired: "Срок хранения истёк",
  storage_unavailable: "Хранилище временно недоступно",
  storage_identity_mismatch: "Не удалось подтвердить соответствие копии",
  storage_delete_failed: "Хранилище не подтвердило удаление",
};
export function ServerCopy({ state, path, csrf, onCsrf, name }: {
  state: CopyState; path: string; csrf: string; onCsrf: (token: string) => void; name: string;
}) {
  const [result, setResult] = useState<{ initial: CopyState; next: CopyState }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const copy = result?.initial === state ? result.next : state;
  async function retry() {
    setBusy(true);
    setError(false);
    try {
      const next = await mutateWithCsrfRetry<CopyState>(path + "/cleanup/retry", csrf, onCsrf, { method: "POST" });
      if (!next || !Object.hasOwn(states, next.status)) throw new Error("invalid_status");
      setResult({ initial: state, next });
    } catch { setError(true); } finally { setBusy(false); }
  }
  const date = copy.removed_at || copy.expires_at;
  return <div className="notice">
    <p role="status">{name} · Копия в Studio: {states[copy.status] ?? "статус неизвестен"}</p>
    {date && <p>{copy.removed_at ? "Удалена" : "Срок хранения до"} {new Date(date).toLocaleString("ru-RU")}</p>}
    {copy.reason && <p>{reasons[copy.reason] ?? "Обновите сведения о задаче для проверки состояния копии."}</p>}
    {copy.retry_available && <button type="button" disabled={busy} onClick={() => void retry()}>Повторить удаление копии</button>}
    {error && <p role="alert">Не удалось подтвердить повтор. Обновите сведения о задаче.</p>}
  </div>;
}
