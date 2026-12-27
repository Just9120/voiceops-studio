import { useCallback, useEffect, useRef, useState } from "react";
import { api, mutateWithCsrfRetry } from "./apiClient";
import type { SttProvider } from "./batchComposerModel";
import type { Credential } from "./credentialContracts";
import {
  parseElevenLabsAccountRefreshResponse,
  type ElevenLabsAccount,
} from "./elevenlabsAccountModel";
import {
  ACCOUNT_POLL_INTERVAL_MS,
  accountSnapshotAt,
  elevenLabsAccountErrorMessage,
  elevenLabsSnapshotLabel,
  elevenLabsTierLabel,
  formatAccountCount,
} from "./elevenlabsAccountPresentation";
import { formatTime } from "./formatters";
import { runBoundedRequest } from "./jobMutationRequest";
import type { SttModeCapability } from "./sttContracts";
import "./sttAccountStatus.css";

const PUBLIC_TARIFFS = {
  elevenlabs: {
    url: "https://elevenlabs.io/pricing/api?price.section=speech_to_text",
    accountAccess: "",
  },
  yandex: {
    url: "https://yandex.cloud/ru/docs/speechkit/pricing",
    accountAccess: "Для данных баланса и квот нужны права на платёжный аккаунт и квоты облака. Ключа SpeechKit для этого недостаточно.",
  },
  tbank: {
    url: "https://developer.tbank.ru/voicekit/intro/tariff",
    accountAccess: "VoiceKit не предоставляет баланс и индивидуальные квоты через подключение STT.",
  },
  mistral: {
    url: "https://docs.mistral.ai/inference/pricing",
    accountAccess: "Ключ распознавания не даёт доступа к данным биллинга и квотам организации.",
  },
  gemini: {
    url: "https://aistudio.google.com/docs/pricing#gemini-3.5-transcribe",
    accountAccess: "Ключ Gemini API не даёт доступа к балансу и квотам проекта.",
  },
};

function publicRate(provider: keyof typeof PUBLIC_TARIFFS, capability?: SttModeCapability) {
  if (!capability) return null;
  const { model, transport } = capability;
  switch (provider) {
    case "elevenlabs":
      return transport === "batch" && (model === "scribe_v2" || model === "scribe_v3")
        ? "0,20 USD за час аудио для файлового Scribe. Дополнительные опции могут оплачиваться отдельно."
        : null;
    case "yandex":
      return transport === "deferred"
        ? "Отложенное распознавание. Стоимость зависит от длительности аудио и тарифа платёжного аккаунта."
        : "Распознавание файлов. Стоимость зависит от длительности аудио и тарифа платёжного аккаунта.";
    case "tbank":
      return transport === "batch" ? "0,63 копейки за секунду онлайн-распознавания файла." : null;
    case "mistral":
      return model === "voxtral-small-transcribe-3" || model === "voxtral-small-transcribe-3-0"
        ? "0,004 USD за минуту аудио для Voxtral Small Transcribe 3."
        : null;
    case "gemini":
      return model === "gemini-3.5-transcribe"
        ? "2 USD за 1 млн входных аудиотокенов и 12 USD за 1 млн выходных текстовых токенов. Тариф платного уровня."
        : null;
  }
}

type AccountProps = {
  credential: Pick<Credential, "id" | "label" | "active_version">;
  csrf: string;
  onCsrf: (csrf: string) => void;
};

function SelectedElevenLabsAccount({ credential, csrf, onCsrf }: AccountProps) {
  const [account, setAccount] = useState<ElevenLabsAccount>();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(false);
  const [now, setNow] = useState(Date.now);
  const generation = useRef(0);
  const manualPending = useRef(false);
  const path = `/provider-accounts/elevenlabs/${encodeURIComponent(credential.id)}`;
  const expectedVersion = credential.active_version;

  const requestAccount = useCallback(async (
    manual: boolean,
    fetchAccount: (signal: AbortSignal) => Promise<unknown>,
  ) => {
    if (manualPending.current) return;
    manualPending.current = manual;
    const request = ++generation.current;
    if (manual) setRefreshing(true);
    setNow(Date.now());
    try {
      const result = await runBoundedRequest(fetchAccount);
      if (request !== generation.current) return;
      const parsed = result.status === "completed"
        ? parseElevenLabsAccountRefreshResponse(result.value)
        : null;
      if (!parsed || parsed.credential.id !== credential.id) {
        throw new Error("invalid_elevenlabs_account_response");
      }
      if (parsed.credential.active_version !== expectedVersion) {
        setAccount(undefined);
        throw new Error("changed_elevenlabs_account_version");
      }
      setAccount(parsed);
      setError(false);
    } catch {
      if (request === generation.current) setError(true);
    } finally {
      if (request === generation.current) {
        manualPending.current = false;
        setLoading(false);
        setRefreshing(false);
        setNow(Date.now());
      }
    }
  }, [credential.id, expectedVersion]);

  useEffect(() => {
    const load = () => void requestAccount(false, (signal) => api<unknown>(path, {
      cache: "no-store",
      signal,
    }));
    load();
    const interval = window.setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === "visible") load();
    }, ACCOUNT_POLL_INTERVAL_MS);
    return () => {
      generation.current++;
      manualPending.current = false;
      window.clearInterval(interval);
    };
  }, [path, requestAccount]);

  const current = account ? accountSnapshotAt(account, now) : undefined;
  const subscription = current?.subscription;
  const billing = subscription?.usage_based_billing;
  const providerError = elevenLabsAccountErrorMessage(current?.error_code ?? null);

  return (
    <div className="stt-account-status-data">
      <div className="stt-account-status-row">
        <b>{credential.label}</b>
        <button type="button" disabled={refreshing} onClick={() =>
          void requestAccount(true, (signal) => mutateWithCsrfRetry(
            `${path}/refresh`, csrf, onCsrf, { method: "POST", signal },
          ))
        }>
          {refreshing ? "Обновляем…" : error || providerError ? "Повторить обновление" : "Обновить"}
        </button>
      </div>
      {loading && <p role="status">Получаем данные подписки…</p>}
      {error && (
        <p className="notice" role="status">
          {current?.fetched_at
            ? "Не удалось обновить подписку. Показаны последние полученные данные."
            : "Не удалось получить данные подписки."}
        </p>
      )}
      {providerError && !error && <p className="notice" role="status">{providerError}</p>}
      {current && (
        <p className="muted">
          {elevenLabsSnapshotLabel(current)}
          {current.fetched_at && <> · получено {formatTime(current.fetched_at)}</>}
        </p>
      )}
      {subscription && billing && (
        <dl className="stt-account-status-values">
          {subscription.tier.toLowerCase() !== "payg" && (
            <div><dt>Подписка</dt><dd>{elevenLabsTierLabel(subscription.tier)}</dd></div>
          )}
          <div>
            <dt>Остаток за период</dt>
            <dd>{formatAccountCount(subscription.period_remaining)} из {formatAccountCount(subscription.period_limit)} по счётчику подписки</dd>
          </div>
          {subscription.reset_at && (
            <div><dt>Обновление лимита</dt><dd>{formatTime(subscription.reset_at)}</dd></div>
          )}
          <div>
            <dt>Платное превышение лимита</dt>
            <dd>{!billing.enabled ? "Выключено" : billing.max_extra_credits === "unlimited"
              ? "Включено, без ограничения"
              : `До ${BigInt(billing.max_extra_credits).toLocaleString("ru-RU")} дополнительных кредитов`}</dd>
          </div>
        </dl>
      )}
      {current && !subscription && <p>Остаток и лимит подписки недоступны.</p>}
    </div>
  );
}

type Props = {
  provider: SttProvider;
  capability?: SttModeCapability;
  credential?: Credential;
  csrf: string;
  onCsrf: (csrf: string) => void;
};

export function PersonalSttAccountPanel({ provider, capability, credential, csrf, onCsrf }: Props) {
  if (provider === "nemotron") return null;
  const tariff = PUBLIC_TARIFFS[provider];
  const rate = publicRate(provider, capability);
  return (
    <section className="stt-account-status" aria-label="Тариф и лимиты распознавания">
      <p className="muted">
        {rate && <>{rate} </>}
        <a href={tariff.url} target="_blank" rel="noreferrer">Публичный тариф провайдера</a>
      </p>
      {provider === "elevenlabs"
        ? credential?.active_version && credential.provider === provider
          ? <SelectedElevenLabsAccount
              key={`${credential.id}:${credential.active_version}`}
              credential={credential}
              csrf={csrf}
              onCsrf={onCsrf}
            />
          : <p className="muted">Выберите активный профиль, чтобы увидеть остаток и лимит подписки.</p>
        : <>
            <dl className="stt-account-status-values">
              <div><dt>Баланс</dt><dd>Недоступен</dd></div>
              <div><dt>Лимиты аккаунта</dt><dd>Недоступны</dd></div>
            </dl>
            <p className="muted">{tariff.accountAccess}</p>
          </>}
      {provider === "tbank" && (
        <p className="muted">
          Стандартный лимит — 50 одновременных запросов STT.{" "}
          <a href="https://developer.tbank.ru/voicekit/intro/limits" target="_blank" rel="noreferrer">Лимиты VoiceKit</a>
        </p>
      )}
      {provider === "gemini" && (
        <p className="muted">
          <a href="https://aistudio.google.com/docs/rate-limits" target="_blank" rel="noreferrer">Квоты проекта</a>
          {" · "}
          <a href="https://aistudio.google.com/docs/billing#balance-history" target="_blank" rel="noreferrer">Управление балансом</a>
        </p>
      )}
    </section>
  );
}
