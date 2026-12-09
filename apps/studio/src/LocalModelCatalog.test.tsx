import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { api, mutateWithCsrfRetry } from "./apiClient";
import { PARAKEET_MODEL, type LocalExecutionDevice } from "./localExecutionContracts";
import { LocalModelCatalog } from "./LocalModelCatalog";

vi.mock("./apiClient", () => ({ api: vi.fn(), mutateWithCsrfRetry: vi.fn() }));

const device: LocalExecutionDevice = {
  id: "test-device", label: "Тестовый ПК", credential_revision: 1, online: true, ready: false,
  runtime_status: "unknown", runtime_version: null, model: null, last_seen_at: null, revoked_at: null,
};

const parakeetRevision = "541d1f99c6b0c3cd0b11a95167540bb8edefd82b";
const previousRevision = "b".repeat(40);
const parakeetName = "Parakeet TDT 0.6B v3";
const parakeetProfile = {
  id: "nvidia/parakeet", source_url: "https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3",
  hub_revision: null, license: "cc-by-4.0", languages: ["ru", "en"], downloads: 10, likes: 1,
  studio: {
    name: parakeetName, model: PARAKEET_MODEL, revision: parakeetRevision, languages: ["ru", "en"],
    diarization: false, word_timestamps: true, download_bytes: 713975456,
  },
};

function mockParakeet(verified: boolean) {
  vi.mocked(api).mockImplementation(async path => path.endsWith("/inventory") ? {
    inventory: {
      cpu: "Synthetic CPU", cpu_threads: 8, ram_bytes: null, disk_free_bytes: 12 * 1073741824,
      gpus: [], execution: ["cpu"], installed: [PARAKEET_MODEL], probes: [],
      model_versions: [
        { model: PARAKEET_MODEL, revision: parakeetRevision, verified, probe: null },
        { model: PARAKEET_MODEL, revision: previousRevision, verified: true, probe: null },
      ],
    },
  } : { items: [parakeetProfile], next_cursor: null });
}

async function loadCatalog() {
  fireEvent.click(screen.getByText("Каталог локальных речевых моделей"));
  fireEvent.change(screen.getByLabelText("Компьютер для подбора"), { target: { value: device.id } });
  fireEvent.click(screen.getByRole("button", { name: "Найти модели" }));
  return screen.findByRole("button", { name: parakeetName, exact: true });
}

it.each(["detected", "verified", "older revision"])("labels an installation according to file evidence (%s)", async (state) => {
  const model = "synthetic";
  const probe = { model, audio_seconds: 2, elapsed_seconds: 1 };
  vi.mocked(api).mockImplementation(async (path) => path.endsWith("/inventory") ? {
    inventory: {
      cpu: "Synthetic CPU", cpu_threads: 8, ram_bytes: null, disk_free_bytes: null, gpus: [],
      execution: ["cpu"], installed: [model], verified_installations: state !== "detected" ? [model] : undefined,
      probes: [probe],
      model_versions: state === "older revision" ? [{ model, revision: "b".repeat(40), verified: true, probe }] : undefined,
    },
  } : {
    items: [{
      id: model, source_url: "https://huggingface.co/test/synthetic", hub_revision: null, access: "gated",
      license: null, languages: [], downloads: null, likes: null,
      studio: { name: "Synthetic model", model, revision: "a".repeat(40), languages: [],
        diarization: true, word_timestamps: true, download_bytes: 100, platform: "Windows x64",
        execution: "CPU", min_ram_bytes: null, max_audio_seconds: 1440,
        weights_url: "https://huggingface.co/test/weights/tree/" + "a".repeat(40) },
    }],
    next_cursor: null,
  });
  render(<LocalModelCatalog devices={[device]} csrf="synthetic" onCsrf={vi.fn()} />);
  fireEvent.click(screen.getByText("Каталог локальных речевых моделей"));
  fireEvent.change(screen.getByLabelText("Компьютер для подбора"), { target: { value: device.id } });
  fireEvent.click(screen.getByRole("button", { name: "Найти модели" }));

  if (state === "verified") {
    expect(await screen.findByText(/файлы проверены/)).toBeInTheDocument();
    expect(screen.getByText(/Проба с холодным запуском/)).toBeInTheDocument();
  } else if (state === "detected") {
    expect(await screen.findByText(/файлы обнаружены, проверка не подтверждена/)).toBeInTheDocument();
    expect(screen.queryByText(/Проба с холодным запуском/)).not.toBeInTheDocument();
  } else {
    expect(await screen.findByText(/Другие версии на ПК: bbbbbbbbbbbb \(проверена\)/)).toBeInTheDocument();
    expect(screen.getByText(/Установка: не подтверждена/)).toBeInTheDocument();
    expect(screen.queryByText(/Проба с холодным запуском/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Установить на выбранном ПК" })).toBeEnabled();
  }
  expect(screen.getByText(/Доступ на Hugging Face: по запросу/)).toBeInTheDocument();
  expect(screen.getByText(/RAM нет данных · предел записи 24 мин/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /Файлы закреплённой ревизии/ })).toHaveAttribute(
    "href", "https://huggingface.co/test/weights/tree/" + "a".repeat(40),
  );
});

it("keeps the cursor bound to the applied search until the draft is submitted", async () => {
  const request = vi.mocked(api);
  request.mockReset();
  request.mockResolvedValueOnce({ items: [], next_cursor: "opaque=" })
    .mockResolvedValueOnce({ items: [], next_cursor: "opaque=" })
    .mockResolvedValueOnce({ items: [parakeetProfile], next_cursor: null });
  render(<LocalModelCatalog devices={[]} csrf="synthetic" onCsrf={vi.fn()} />);
  fireEvent.click(screen.getByText("Каталог локальных речевых моделей"));
  const search = screen.getByLabelText("Название модели");
  fireEvent.change(search, { target: { value: "first" } });
  fireEvent.click(screen.getByRole("button", { name: "Найти модели" }));
  const next = await screen.findByRole("button", { name: "Показать ещё модели" });
  expect(next).toBeEnabled();

  fireEvent.change(search, { target: { value: "second" } });
  expect(next).toBeDisabled();
  expect(screen.getByText(/Показаны результаты предыдущего поиска/)).toBeInTheDocument();
  fireEvent.click(next);
  expect(request).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Найти модели" }));
  await screen.findByText(/На этой странице нет моделей/);
  fireEvent.click(screen.getByRole("button", { name: "Показать ещё модели" }));
  expect(await screen.findByRole("button", { name: parakeetName, exact: true })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Показать ещё модели" })).not.toBeInTheDocument();
  const urls = request.mock.calls.map(([path]) => new URL(path, "https://studio.example.test").searchParams);
  expect(urls.map(query => [query.get("search"), query.get("cursor")])).toEqual([
    ["first", null], ["second", null], ["second", "opaque="],
  ]);
});

it("requests a repair of the pinned revision without starting a local download from the browser", async () => {
  mockParakeet(false);
  const request = vi.mocked(mutateWithCsrfRetry);
  request.mockReset();
  request.mockResolvedValue({ pending: true });
  render(<LocalModelCatalog devices={[device]} csrf="synthetic" onCsrf={vi.fn()} />);
  await loadCatalog();
  const actionMenu = screen.getByRole("button", { name: `Действия модели: ${parakeetName}` });
  vi.spyOn(actionMenu, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 100, 44, 44));
  await userEvent.click(actionMenu);
  await userEvent.click(screen.getByRole("menuitem", { name: "Восстановить Parakeet" }));
  expect(await screen.findByRole("status")).toHaveTextContent("подтвердите установку и укажите диск");
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "/local-execution/devices/test-device/model-install", "synthetic", expect.any(Function),
    { method: "POST", body: JSON.stringify({ model: PARAKEET_MODEL, revision: parakeetRevision }), signal: expect.any(AbortSignal) },
  );
});

it("opens installed versions and hands off only the version currently ready on that computer", async () => {
  mockParakeet(true);
  const onUseModel = vi.fn();
  const onCsrf = vi.fn();
  const runtime = { ...device, ready: true, runtime_status: "ready" as const, model: PARAKEET_MODEL, last_seen_at: new Date().toISOString() };
  const { rerender } = render(<LocalModelCatalog devices={[{ ...runtime, model_revision: previousRevision }]} csrf="synthetic" onCsrf={onCsrf} onUseModel={onUseModel} />);
  await userEvent.click(await loadCatalog());
  await userEvent.click(screen.getByRole("button", { name: "Управлять моделями" }));
  const use = screen.getByRole("button", { name: "Использовать в транскрипции" });
  expect(use).toBeDisabled();
  expect(screen.getByText("Выбор активной версии и удаление выполняются в Companion на этом компьютере.")).toBeVisible();
  expect(screen.getByText(previousRevision.slice(0, 12)).parentElement).toHaveTextContent("Выбрана в Companion");
  rerender(<LocalModelCatalog devices={[{ ...runtime, model_revision: parakeetRevision }]} csrf="synthetic" onCsrf={onCsrf} onUseModel={onUseModel} />);
  expect(use).toBeEnabled();
  await userEvent.click(use);
  expect(onUseModel).toHaveBeenCalledExactlyOnceWith({ deviceId: device.id, model: PARAKEET_MODEL, revision: parakeetRevision });
});
