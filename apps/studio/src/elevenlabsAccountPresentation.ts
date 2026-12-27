import type { ElevenLabsAccount, ProviderSnapshotState } from "./elevenlabsAccountModel";

export const ACCOUNT_POLL_INTERVAL_MS = 60_000;

const ERROR_MESSAGES: Record<string, string> = {
  credential_unavailable: "Сохранённый ключ недоступен. Замените или подключите его заново.",
  provider_authentication_rejected: "ElevenLabs отклонил ключ. Проверьте или замените его.",
  provider_scope_rejected:
    "Ключу не хватает доступа к User/Subscription или Workspace Analytics либо не подходит IP allowlist.",
  provider_request_rejected: "ElevenLabs отклонил запрос статистики.",
  provider_rate_limited: "ElevenLabs временно ограничил обновление. Последние данные сохранены.",
  provider_timeout: "ElevenLabs не ответил вовремя. Последние данные сохранены.",
  provider_unavailable: "Статистика ElevenLabs временно недоступна.",
  malformed_provider_response: "ElevenLabs вернул неподдерживаемый формат статистики.",
};

export function elevenLabsAccountErrorMessage(code: string | null) {
  return code ? ERROR_MESSAGES[code] ?? "Не удалось обновить данные ElevenLabs." : "";
}

export function formatAccountCount(value: number) {
  return new Intl.NumberFormat("ru-RU").format(value);
}

export function elevenLabsTierLabel(value: string) {
  const labels: Record<string, string> = {
    free: "Бесплатный",
    starter: "Starter",
    creator: "Creator",
    pro: "Pro",
    scale: "Scale",
    business: "Business",
    enterprise: "Enterprise",
  };
  return labels[value.toLowerCase()] ?? value;
}

export function elevenLabsSnapshotLabel(account: ElevenLabsAccount) {
  if (account.state === "current") return "Актуально";
  if (account.state === "stale") return "Последние подтверждённые данные";
  return "Данные недоступны";
}

const ACCOUNT_FRESH_FOR_MS = 300_000;

function stateAt(state: ProviderSnapshotState, fetchedAt: string | null, now: number) {
  if (state === "current" && (!fetchedAt || now - Date.parse(fetchedAt) > ACCOUNT_FRESH_FOR_MS)) {
    return "stale";
  }
  return state;
}

export function accountSnapshotAt(account: ElevenLabsAccount, now: number): ElevenLabsAccount {
  return {
    ...account,
    state: stateAt(account.state, account.fetched_at, now),
    workspace_usage: {
      ...account.workspace_usage,
      state: stateAt(account.workspace_usage.state, account.workspace_usage.fetched_at, now),
    },
  };
}
