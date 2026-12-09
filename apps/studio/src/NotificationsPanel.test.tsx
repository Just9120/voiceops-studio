import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi } from "vitest";

import { NotificationsPanel, parseNotificationPreferences } from "./NotificationsPanel";
import { api, mutateWithCsrfRetry } from "./apiClient";

vi.mock("./apiClient", async () => {
  const actual = await vi.importActual<typeof import("./apiClient")>("./apiClient");
  return {
    ...actual,
    api: vi.fn(),
    mutateWithCsrfRetry: vi.fn(),
  };
});

const payload = {
  channels: {
    web_push: {
      enabled: false,
      configured: false,
      subscription_count: 0,
      vapid_public_key: null,
    },
    email: { enabled: false, configured: false },
    telegram: { enabled: false, configured: true },
  },
  recent_deliveries: [],
};

describe("NotificationsPanel", () => {
  beforeEach(() => {
    vi.mocked(api).mockResolvedValue(payload);
    vi.mocked(mutateWithCsrfRetry).mockResolvedValue({
      ...payload,
      channels: {
        ...payload.channels,
        telegram: { enabled: true, configured: true },
      },
    });
  });

  it("rejects incomplete server payloads", () => {
    expect(parseNotificationPreferences({ channels: {}, recent_deliveries: [] })).toBeNull();
    expect(parseNotificationPreferences(payload)).not.toBeNull();
  });

  it("offers only Telegram and opts in explicitly", async () => {
    const onCsrf = vi.fn();
    render(<NotificationsPanel csrf="csrf-safe" onCsrf={onCsrf} />);

    expect(await screen.findByRole("heading", { name: "Уведомления в Telegram" })).toBeInTheDocument();
    expect(screen.queryByText("Уведомления в браузере")).not.toBeInTheDocument();
    expect(screen.queryByText("Email")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("switch", { name: "Уведомления в Telegram" }));

    await waitFor(() =>
      expect(mutateWithCsrfRetry).toHaveBeenCalledWith(
        "/notifications/preferences",
        "csrf-safe",
        onCsrf,
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({ telegram_enabled: true }),
        }),
      ),
    );
    expect(await screen.findByText("Канал включён.")).toBeInTheDocument();
  });

  it("explains unconfigured Telegram and does not send a preference update", async () => {
    vi.mocked(mutateWithCsrfRetry).mockClear();
    vi.mocked(api).mockResolvedValue({
      ...payload,
      channels: { ...payload.channels, telegram: { enabled: true, configured: false } },
    });
    render(<NotificationsPanel csrf="csrf-safe" onCsrf={vi.fn()} />);
    const toggle = await screen.findByRole("switch", { name: "Уведомления в Telegram" });
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Попросите того, кто настроил Studio, подключить Telegram.")).toBeInTheDocument();
    await userEvent.click(toggle);
    expect(mutateWithCsrfRetry).not.toHaveBeenCalled();
  });
});
