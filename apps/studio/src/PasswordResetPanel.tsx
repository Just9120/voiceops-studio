import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, rateLimitMessage } from "./apiClient";
import { StudioLoginShell } from "./StudioLoginShell";

export function PasswordResetPanel({ onReset, onBack, backLabel = "Вернуться ко входу" }: {
  onReset?: () => void;
  onBack?: () => void;
  backLabel?: string;
} = {}) {
  const [token, setToken] = useState(() => {
    const match = /^#password-reset=([A-Za-z0-9_-]{32,128})$/.exec(window.location.hash);
    return match?.[1] ?? "";
  });
  const heading = useRef<HTMLHeadingElement>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (token) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    heading.current?.focus();
  }, [token]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const data = new FormData(event.currentTarget);
    setPending(true); setError(""); setMessage("");
    try {
      if (token) {
        await api("/auth/password-reset/confirm", { method: "POST", signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ token, new_password: String(data.get("password") ?? "") }) });
        setToken(""); setMessage("Пароль изменён. Войдите с новым паролем; прежние сессии завершены.");
        onReset?.();
      } else {
        const result = await api<{ delivery: string }>("/auth/password-reset/request", { method: "POST", signal: AbortSignal.timeout(20_000),
          body: JSON.stringify({ email: String(data.get("email") ?? "") }) });
        setMessage(result.delivery === "configured"
          ? "Если аккаунт существует, письмо отправлено в очередь. Проверьте почту и папку спама. Ссылка действует 15 минут."
          : "Почтовое восстановление пока не настроено оператором Studio. Обратитесь к владельцу сервиса.");
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 429) {
        setError(rateLimitMessage(reason));
      } else if (reason instanceof TypeError) {
        setError("Не удалось связаться со Studio. Проверьте подключение к интернету и попробуйте ещё раз.");
      } else if (token && reason instanceof ApiError && reason.status === 422) {
        setError("Ссылка недействительна или устарела. Запросите новое письмо.");
      } else {
        setError(token ? "Не удалось изменить пароль. Попробуйте ещё раз." : "Не удалось запросить ссылку. Попробуйте ещё раз.");
      }
    } finally { setPending(false); }
  }
  return <StudioLoginShell showAccountBadge={false}>
    <header className="workspace-heading">
      <h1 className="page-title" ref={heading} tabIndex={-1}>{token ? "Новый пароль" : "Сброс пароля"}</h1>
      <p id="password-reset-hint">{token ? "Не меньше 12 символов." : "Введите почту, с которой вы входите в Studio."}</p>
    </header>
    <form className="card login studio-login-card password-reset-card" onSubmit={submit} aria-label="Восстановление доступа">
      {token ? <label key="new-password">Новый пароль<input name="password" type="password" autoComplete="new-password" minLength={12} maxLength={1024}
        required aria-describedby="password-reset-hint" /></label>
        : <label key="email">Почта<input name="email" type="email" autoComplete="username" required aria-describedby="password-reset-hint" /></label>}
      <button type="submit" className="primary" disabled={pending}>
        {pending ? "Отправляем…" : token ? "Сохранить новый пароль" : "Отправить письмо"}
      </button>
      {token ? <button type="button" className="secondary" disabled={pending} onClick={() => {
        setToken("");
        setError("");
        setMessage("");
      }}>Запросить новую ссылку</button>
        : onBack ? <button type="button" className="secondary" disabled={pending} onClick={onBack}>{backLabel}</button>
          : <a className="button-like secondary" href="/">{backLabel}</a>}
      {message && <p role="status">{message}</p>}
      {error && <p role="alert" className="error">{error}</p>}
    </form>
  </StudioLoginShell>;
}
