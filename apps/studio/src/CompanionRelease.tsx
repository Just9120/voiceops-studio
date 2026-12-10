import { useEffect, useState } from "react";
import { api, ApiError } from "./apiClient";

export type CompanionInstaller = { version: string; sha256: string; bytes: number; signed: false };
type ReleaseState = { status: "loading" | "missing" | "invalid" | "error" | "timeout" }
  | { status: "ready"; release: CompanionInstaller };

const RELEASE_TIMEOUT_MS = 15_000;

function isRelease(value: unknown): value is CompanionInstaller {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<CompanionInstaller>;
  return candidate.signed === false && typeof candidate.sha256 === "string" && /^[a-f0-9]{64}$/.test(candidate.sha256)
    && typeof candidate.version === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(candidate.version)
    && typeof candidate.bytes === "number" && Number.isSafeInteger(candidate.bytes) && candidate.bytes > 0;
}

export function CompanionDownloadLink({ release, onRequest }: { release: CompanionInstaller; onRequest?: () => void }) {
  return <a className="button-like primary" href={`/api/local-execution/companion-release/${release.sha256}/download`}
    onClick={(event) => {
      if (!event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) onRequest?.();
    }}>Скачать установщик Windows</a>;
}

export function CompanionRelease({ onShowDetails, onReleaseChange }: {
  onReleaseChange?: (release: CompanionInstaller | null) => void;
  onShowDetails?: (release: CompanionInstaller) => void;
}) {
  const [state, setState] = useState<ReleaseState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [copyMessage, setCopyMessage] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => {
      controller.abort();
      setState({ status: "timeout" });
    }, RELEASE_TIMEOUT_MS);
    void api<unknown>("/local-execution/companion-release", { signal: controller.signal }).then(value => {
      if (!controller.signal.aborted) {
        setState(isRelease(value) ? { status: "ready", release: value } : { status: "invalid" });
      }
    }).catch((failure: unknown) => {
      if (!controller.signal.aborted) {
        setState({ status: failure instanceof ApiError && failure.status === 404 ? "missing" : "error" });
      }
    }).finally(() => window.clearTimeout(timeout));
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [attempt]);

  const messages = {
    loading: "Проверяем доступность установщика Windows…",
    missing: "Установщик Windows сейчас недоступен.",
    invalid: "Данные об установщике не прошли проверку. Скачивание недоступно.",
    error: "Не удалось проверить доступность установщика.",
    timeout: "Studio не дождалась ответа об установщике. Попробуйте ещё раз.",
  };
  const release = state.status === "ready" ? state.release : null;
  useEffect(() => { onReleaseChange?.(release); }, [onReleaseChange, release]);
  return <section className={onShowDetails ? "card companion-installer-card" : "notice"} aria-labelledby="companion-release-title">
    {onShowDetails ? <h2 id="companion-release-title">Установщик</h2>
      : <h4 id="companion-release-title">Подключить компьютер</h4>}
    {state.status !== "ready" && <>
      <p role="status">{messages[state.status]}</p>
      {state.status !== "loading" && <button type="button" onClick={() => {
        setState({ status: "loading" });
        setAttempt(value => value + 1);
      }}>Проверить установщик снова</button>}
    </>}
    {release && onShowDetails && <>
      <dl className="companion-file-details">
        <div><dt>Платформа</dt><dd>Windows x64</dd></div>
        <div><dt>Версия</dt><dd>{release.version}</dd></div>
        <div><dt>Размер</dt><dd>{Math.ceil(release.bytes / 1048576)} МиБ</dd></div>
      </dl>
      <p className="muted">Закрытая тестовая сборка без цифровой подписи. Проверьте SHA‑256 перед запуском.</p>
      <button type="button" className="secondary" onClick={() => onShowDetails(release)}>Сведения о файле</button>
    </>}
    {release && !onShowDetails && <div className="companion-release-panels">
      <div>
        <p>Закрытая тестовая сборка для Windows x64, версия {release.version}, {Math.ceil(release.bytes / 1048576)} МиБ.
          Установщик без цифровой подписи. Сравните SHA‑256 скачанного файла со значением на этом экране. Запускайте файл только при совпадении.</p>
        <CompanionDownloadLink release={release} />
        <p>После запуска подтвердите подключение в браузере. Модели устанавливаются отдельно.</p>
      </div>
      <div className="companion-checksum">
        <b>Контрольная сумма SHA‑256</b>
        <code>{release.sha256}</code>
        <button type="button" className="secondary" onClick={() => void navigator.clipboard?.writeText(release.sha256)
          .then(() => setCopyMessage("SHA‑256 скопирован."))
          .catch(() => setCopyMessage("Скопируйте значение вручную."))} disabled={!navigator.clipboard}>
          Скопировать SHA‑256
        </button>
        {copyMessage && <span role="status">{copyMessage}</span>}
      </div>
    </div>}
  </section>;
}
