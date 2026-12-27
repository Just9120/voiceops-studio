import { useState } from "react";
import { ApiError, mutateWithCsrfRetry } from "./apiClient";

type SaveTarget = Pick<FileSystemFileHandle, "createWritable" | "getFile">;
type Picker = (config: { suggestedName?: string }) => Promise<SaveTarget>;

export async function writeCompleteFile(response: Response, target: SaveTarget) {
  const length = Number(response.headers.get("Content-Length"));
  const receipt = response.headers.get("X-Studio-Download-Receipt");
  if (response.status !== 200 || response.redirected || !response.body || !receipt ||
      !Number.isSafeInteger(length) || length <= 0 || response.headers.has("Content-Range")) {
    await response.body?.cancel();
    throw new Error("invalid_download");
  }
  const output = await target.createWritable();
  let received = 0;
  try {
    await response.body.pipeTo(new WritableStream({
      async write(chunk) {
        received += chunk.byteLength;
        if (received > length) throw new Error("oversized_download");
        await output.write(chunk);
      },
    }));
    if (received !== length) throw new Error("incomplete_download");
    await output.close();
  } catch (error) {
    await output.abort().catch(() => undefined);
    throw error;
  }
  const saved = await target.getFile();
  if (saved.size !== length) throw new Error("incomplete_save");
  return receipt;
}

type Props = { managed?: boolean; jobId: string; filename?: string | null; label: string; csrf: string; onCsrf: (token: string) => void; onFinish?: () => void };
export function ManagedDownload({ managed, jobId, filename, label, csrf, onCsrf, onFinish }: Props) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const path = `/audio-preparations/${jobId}/download`;
  const picker = (window as Window & { showSaveFilePicker?: Picker }).showSaveFilePicker;
  async function save() {
    if (busy || !picker) return;
    setBusy(true);
    setMessage("");
    let written = false;
    let started = false;
    try {
      const target = await picker.call(window, { suggestedName: filename || undefined });
      started = true;
      const response = await fetch(`/api${path}?managed=true`, { cache: "no-store", redirect: "error" });
      const receipt = await writeCompleteFile(response, target);
      written = true;
      // The server persists its receipt just after sending the last byte.
      const confirm = () => mutateWithCsrfRetry<{ confirmed: boolean }>(path + "/confirm", csrf, onCsrf,
        { method: "POST", body: JSON.stringify({ receipt_id: receipt }) });
      const result = await confirm().catch(async error => {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        await new Promise(resolve => setTimeout(resolve, 500));
        return confirm();
      });
      if (result.confirmed !== true) throw new Error("not_confirmed");
      setMessage("Файл сохранён. Studio получила подтверждение.");
    } catch (error) {
      if (started || !(error instanceof DOMException && error.name === "AbortError")) {
        setMessage(written ? "Файл записан. Не удалось проверить подтверждение в Studio." :
          "Сохранение не подтверждено. Проверьте файл и при необходимости повторите скачивание.");
      }
    } finally {
      setBusy(false);
      if (started) onFinish?.();
    }
  }
  return <>
    {managed && picker ? <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{busy ? "Сохраняем…" : label}</button>
      : <a className="button-like primary" href={`/api${path}`} onClick={onFinish}>{label}</a>}
    {message && <p role="status">{message}</p>}
  </>;
}
