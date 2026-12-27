import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ElevenLabsAccountPanel } from "./ElevenLabsAccountPanel";
import { PersonalSttAccountPanel } from "./PersonalSttAccountPanel";
import type { Credential } from "./credentialContracts";
import type { SttModeCapability } from "./sttContracts";


const validAccount = {
  credential: { id: "cred-1", label: "Основной", active_version: 2 },
  state: "current",
  fetched_at: "2026-08-30T12:00:00Z",
  last_attempt_at: "2026-08-30T12:00:00Z",
  error_code: null,
  subscription: {
    tier: "creator",
    status: "active",
    period_usage: 2500,
    period_limit: 10000,
    period_remaining: 7500,
    period_unit: "characters",
    reset_at: "2026-09-01T00:00:00Z",
    billing_period: "monthly_period",
    refresh_period: "monthly_period",
    usage_based_billing: { enabled: true, max_extra_credits: "5000" },
    current_overage: { amount: "1.25000000", currency: "USD" },
    open_invoices: { present: true, count: 1, total_due_cents: 125, currency: "USD" },
    next_invoice: {
      amount_due_cents: 2299,
      subtotal_cents: 2000,
      tax_cents: 299,
      currency: "USD",
      payment_attempt_at: "2026-09-01T00:00:00Z",
    },
    pending_change_present: false,
  },
  workspace_usage: {
    state: "current",
    fetched_at: "2026-08-30T12:00:00Z",
    error_code: null,
    window: {
      start: "2026-08-01T00:00:00Z",
      end: "2026-08-30T12:00:00Z",
      basis: "provider_reset_period",
    },
    unit: "credits",
    total: "140.00000000",
    products: [{ product_type: "speech-to-text", credits: "140.00000000" }],
  },
};


const api = vi.fn();
const mutateWithCsrfRetry = vi.fn();

vi.mock("./apiClient", async (importOriginal) => {
  const original = await importOriginal<typeof import("./apiClient")>();
  return {
    ...original,
    api: (...args: unknown[]) => api(...args),
    mutateWithCsrfRetry: (...args: unknown[]) => mutateWithCsrfRetry(...args),
  };
});

describe("ElevenLabs account panel", () => {
  beforeEach(() => {
    api.mockReset();
    mutateWithCsrfRetry.mockReset();
  });

  it("separates provider actuals from nominal job cost and refreshes explicitly", async () => {
    api.mockResolvedValue({ accounts: [validAccount] });
    mutateWithCsrfRetry.mockResolvedValue({
      account: {
        ...validAccount,
        subscription: {
          ...validAccount.subscription,
          current_overage: { amount: "2.50000000", currency: "USD" },
        },
      },
    });
    const onCsrf = vi.fn();
    render(
      <ElevenLabsAccountPanel csrf="csrf-value" onCsrf={onCsrf} />,
    );

    expect(await screen.findByText("Creator")).toBeInTheDocument();
    expect(screen.getByText(/2 500 из 10 000/)).toBeInTheDocument();
    expect(screen.getByText(/оставшиеся кредиты и дополнительные расходы/)).toBeInTheDocument();
    expect(screen.getByText(/без пересчёта в минуты/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("api_key");

    await userEvent.click(screen.getByRole("button", { name: "Обновить" }));
    await waitFor(() => expect(mutateWithCsrfRetry).toHaveBeenCalledTimes(1));
    expect(mutateWithCsrfRetry).toHaveBeenCalledWith(
      "/provider-accounts/elevenlabs/cred-1/refresh",
      "csrf-value",
      onCsrf,
      { method: "POST" },
    );
    expect(await screen.findByText(/2,50/)).toBeInTheDocument();
  });

  it("shows scope failure without fabricating billing values", async () => {
    api.mockResolvedValue({
      accounts: [
        {
          ...validAccount,
          state: "unavailable",
          fetched_at: null,
          error_code: "provider_scope_rejected",
          subscription: null,
          workspace_usage: {
            state: "unavailable",
            fetched_at: null,
            error_code: "provider_scope_rejected",
            window: null,
            unit: null,
            total: null,
            products: [],
          },
        },
      ],
    });
    render(<ElevenLabsAccountPanel csrf="csrf" onCsrf={vi.fn()} />);
    expect((await screen.findAllByText(/не хватает доступа/)).length).toBeGreaterThan(0);
    expect(screen.getByText(/Актуальные данные подписки пока не получены/)).toBeInTheDocument();
    expect(screen.queryByText("creator")).not.toBeInTheDocument();
  });

  it("shows account data when invoice breakdown and payment date are unavailable", async () => {
    api.mockResolvedValue({ accounts: [{
      ...validAccount,
      subscription: {
        ...validAccount.subscription,
        next_invoice: {
          ...validAccount.subscription.next_invoice,
          subtotal_cents: null,
          tax_cents: null,
          payment_attempt_at: null,
        },
      },
    }] });
    render(<ElevenLabsAccountPanel csrf="csrf" onCsrf={vi.fn()} />);
    expect(await screen.findByText("Creator")).toBeInTheDocument();
    expect(screen.getByText(/22,99/)).toBeInTheDocument();
    expect(screen.getByText("ElevenLabs не передал дату оплаты")).toBeInTheDocument();
    expect(screen.queryByText(/Актуальные данные подписки пока не получены/)).not.toBeInTheDocument();
  });

  it("does not present PAYG as the name of the base subscription", async () => {
    api.mockResolvedValue({ accounts: [{
      ...validAccount,
      subscription: { ...validAccount.subscription, tier: "payg" },
    }] });
    render(<ElevenLabsAccountPanel csrf="csrf" onCsrf={vi.fn()} />);
    expect(await screen.findByText("Нет данных")).toBeInTheDocument();
    expect(screen.getByText(/вернул способ оплаты PAYG/)).toBeInTheDocument();
    expect(screen.getByText(/Порядок списания между ними не указан/)).toBeInTheDocument();
  });

  it("keeps newer manual data through a late settings poll and expires it during subsequent failures", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(validAccount.fetched_at));
      let resolvePoll: (value: unknown) => void = () => {};
      api
        .mockResolvedValueOnce({ accounts: [validAccount] })
        .mockReturnValueOnce(new Promise((resolve) => { resolvePoll = resolve; }))
        .mockRejectedValue(new TypeError("unreachable"));
      mutateWithCsrfRetry.mockResolvedValue({ account: {
        ...validAccount,
        fetched_at: "2026-08-30T12:01:00Z",
        subscription: { ...validAccount.subscription, period_usage: 4000, period_remaining: 6000 },
      } });
      render(<ElevenLabsAccountPanel csrf="csrf" onCsrf={vi.fn()} />);
      await act(async () => {});
      expect(screen.getByText("Актуально")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
      await act(async () => {});
      await act(async () => resolvePoll({ accounts: [validAccount] }));
      expect(screen.getByText(/4 000 из 10 000/)).toBeInTheDocument();
      expect(screen.queryByText(/2 500 из 10 000/)).not.toBeInTheDocument();

      await act(async () => { await vi.advanceTimersByTimeAsync(360_000); });
      expect(screen.getByText(/Последние подтверждённые данные/)).toBeInTheDocument();
      expect(screen.getByText(/4 000 из 10 000/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});


const elevenLabsCredential: Credential = {
  ...validAccount.credential,
  provider: "elevenlabs",
  status: "active",
  masked_value: "masked",
  folder_id: null,
};

const capability: SttModeCapability = {
  mode: "standard",
  model: "scribe_v2",
  transport: "batch",
  languages: ["ru"],
  diarization: true,
  dictionaries: true,
  file_constraints: { max_bytes: null, max_duration_seconds: 3600, audio_channels: [1] },
  health: { available: true, consecutive_failures: 0, retry_after_seconds: null },
};

function personalElevenLabs(credential = elevenLabsCredential) {
  return <PersonalSttAccountPanel
    provider="elevenlabs"
    capability={capability}
    credential={credential}
    csrf="csrf"
    onCsrf={vi.fn()}
  />;
}

describe("personal STT account panel", () => {
  beforeEach(() => {
    api.mockReset();
    mutateWithCsrfRetry.mockReset();
  });

  afterEach(() => vi.useRealTimers());

  it("shows only the selected ElevenLabs account and retries after a failed manual refresh", async () => {
    api.mockResolvedValue({ account: validAccount });
    mutateWithCsrfRetry.mockRejectedValueOnce(new TypeError("connection lost"));
    mutateWithCsrfRetry.mockResolvedValueOnce({ account: {
      ...validAccount,
      subscription: { ...validAccount.subscription, period_remaining: 0 },
    } });
    render(personalElevenLabs());

    const region = within(screen.getByRole("region", { name: "Тариф и лимиты распознавания" }));
    expect(await region.findByText(/7 500 из 10 000/)).toBeInTheDocument();
    expect(region.getByText(/0,20 USD за час/)).toBeInTheDocument();
    expect(api).toHaveBeenCalledExactlyOnceWith(
      "/provider-accounts/elevenlabs/cred-1",
      { cache: "no-store", signal: expect.any(AbortSignal) },
    );
    await userEvent.click(region.getByRole("button", { name: "Обновить" }));
    expect(await region.findByText(/Показаны последние полученные данные/)).toBeInTheDocument();
    expect(region.getByText(/7 500 из 10 000/)).toBeInTheDocument();

    await userEvent.click(region.getByRole("button", { name: "Повторить обновление" }));
    expect(await region.findByText(/0 из 10 000/)).toBeInTheDocument();
    expect(region.queryByText(/Недостаточно/)).not.toBeInTheDocument();
    expect(mutateWithCsrfRetry).toHaveBeenLastCalledWith(
      "/provider-accounts/elevenlabs/cred-1/refresh", "csrf", expect.any(Function),
      { method: "POST", signal: expect.any(AbortSignal) },
    );
  });

  it("discards a late response from the previous profile and hides an old version after rotation", async () => {
    let resolvePrevious: (value: unknown) => void = () => {};
    api.mockReturnValueOnce(new Promise((resolve) => { resolvePrevious = resolve; }));
    const other = { ...elevenLabsCredential, id: "cred-2", label: "Отдельный профиль" };
    const otherAccount = {
      ...validAccount,
      credential: { id: other.id, label: other.label, active_version: 2 },
      subscription: { ...validAccount.subscription, period_remaining: 4000 },
    };
    api.mockResolvedValue({ account: otherAccount });
    const { rerender } = render(personalElevenLabs());
    rerender(personalElevenLabs(other));
    expect(await screen.findByText(/4 000 из 10 000/)).toBeInTheDocument();
    await act(async () => resolvePrevious({ account: validAccount }));
    expect(screen.queryByText(/7 500 из 10 000/)).not.toBeInTheDocument();

    rerender(personalElevenLabs({ ...other, active_version: 3 }));
    expect(await screen.findByText("Не удалось получить данные подписки.")).toBeInTheDocument();
    expect(screen.queryByText(/4 000 из 10 000/)).not.toBeInTheDocument();
  });

  it("rejects an in-flight poll after a manual update and ages the last good data when the server remains unreachable", async () => {
    vi.useFakeTimers();
    const fetchedAt = "2026-08-30T12:00:00Z";
    vi.setSystemTime(new Date(fetchedAt));
    let resolvePoll: (value: unknown) => void = () => {};
    api
      .mockResolvedValueOnce({ account: validAccount })
      .mockReturnValueOnce(new Promise((resolve) => { resolvePoll = resolve; }))
      .mockRejectedValue(new TypeError("unreachable"));
    mutateWithCsrfRetry.mockResolvedValue({ account: {
      ...validAccount,
      fetched_at: "2026-08-30T12:01:00Z",
      subscription: { ...validAccount.subscription, period_remaining: 8000 },
    } });

    render(personalElevenLabs());
    await act(async () => {});
    expect(screen.getByText(/Актуально/)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    fireEvent.click(screen.getByRole("button", { name: "Обновить" }));
    await act(async () => {});
    expect(screen.getByText(/8 000 из 10 000/)).toBeInTheDocument();
    await act(async () => resolvePoll({ account: validAccount }));
    expect(screen.queryByText(/7 500 из 10 000/)).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(360_000); });
    expect(screen.getByText(/Последние подтверждённые данные/)).toBeInTheDocument();
    expect(screen.getByText(/8 000 из 10 000/)).toBeInTheDocument();
  });

  it.each([
    ["yandex", "general", /Отложенное распознавание/],
    ["tbank", "default", /0,63 копейки/],
    ["mistral", "voxtral-small-transcribe-3", /0,004 USD/],
    ["gemini", "gemini-3.5-transcribe", /1 млн входных аудиотокенов/],
  ] as const)("links to %s pricing without fetching private data using an STT key", (provider, model, rate) => {
    render(<PersonalSttAccountPanel
      provider={provider}
      capability={{ ...capability, model, transport: provider === "yandex" ? "deferred" : "batch" }}
      credential={{ ...elevenLabsCredential, provider }}
      csrf="csrf"
      onCsrf={vi.fn()}
    />);
    expect(screen.getByText(rate)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Публичный тариф провайдера" })).toHaveAttribute("href", expect.stringMatching(/^https:/));
    expect(screen.queryByRole("button", { name: "Обновить" })).not.toBeInTheDocument();
    expect(api).not.toHaveBeenCalled();
  });
});

it("prompts for an active ElevenLabs key in Russian when the account list is empty", async () => {
  api.mockResolvedValue({ accounts: [] });
  render(<ElevenLabsAccountPanel csrf="csrf" onCsrf={vi.fn()} />);
  expect(await screen.findByText("Добавьте активный ключ ElevenLabs ниже.")).toBeInTheDocument();
});
