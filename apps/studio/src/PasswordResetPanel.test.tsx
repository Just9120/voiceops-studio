import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { PasswordResetPanel } from "./PasswordResetPanel";

afterEach(() => { vi.unstubAllGlobals(); window.history.replaceState(null, "", "/"); });

it("requests access email without revealing whether the account exists", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({accepted: true, delivery: "configured"})));
  vi.stubGlobal("fetch", fetcher);
  render(<PasswordResetPanel />);
  await userEvent.type(screen.getByLabelText("Почта"), "synthetic@example.test");
  await userEvent.click(screen.getByRole("button", { name: "Отправить письмо" }));
  expect(await screen.findByText(/Если аккаунт существует/)).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith("/api/auth/password-reset/request", expect.objectContaining({ method: "POST" }));
});

it("removes the single-use token from the URL and confirms the new password", async () => {
  const token = "x".repeat(43);
  window.history.replaceState(null, "", `/#password-reset=${token}`);
  const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ok: true})));
  vi.stubGlobal("fetch", fetcher);
  render(<PasswordResetPanel />);
  expect(window.location.hash).toBe("");
  expect(screen.getByRole("heading", { level: 1, name: "Новый пароль" })).toHaveFocus();
  expect(screen.getByLabelText("Новый пароль")).toHaveAccessibleDescription("Не меньше 12 символов.");
  expect(screen.queryByText(token)).not.toBeInTheDocument();
  await userEvent.type(screen.getByLabelText("Новый пароль"), "synthetic-new-password");
  await userEvent.click(screen.getByRole("button", { name: "Сохранить новый пароль" }));
  expect(await screen.findByText(/Пароль изменён/)).toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledWith("/api/auth/password-reset/confirm", expect.objectContaining({
    body: JSON.stringify({token, new_password: "synthetic-new-password"})
  }));
});


it.each([
  [new Response(null, { status: 429, headers: { "Retry-After": "75" } }), /Попробуйте снова через 2 минуты/],
  [new Response(null, { status: 429, headers: { "Retry-After": "unknown" } }), /Попробуйте позже/],
  [new Response(null, { status: 429 }), /Попробуйте позже/],
  [new Response(null, { status: 503 }), /Не удалось запросить ссылку/],
  [new Response(null, { status: 422 }), /Не удалось запросить ссылку/],
  [new TypeError("Failed to fetch"), /Проверьте подключение к интернету/],
])("shows a specific recovery message for %s", async (failure, message) => {
  const fetcher = vi.fn();
  if (failure instanceof Error) fetcher.mockRejectedValue(failure);
  else fetcher.mockResolvedValue(failure);
  vi.stubGlobal("fetch", fetcher);
  render(<PasswordResetPanel />);
  await userEvent.type(screen.getByLabelText("Почта"), "synthetic@example.test");
  await userEvent.click(screen.getByRole("button", { name: "Отправить письмо" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
});
