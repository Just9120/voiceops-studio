import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SttDictionariesPanel } from "./SttDictionariesPanel";
import type { SttDictionary } from "./sttContracts";

const response = (body: unknown, status = 200) =>
  Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    json: () => Promise.resolve(body),
    clone: () => ({ json: () => Promise.resolve(body) }),
  } as Response);

describe("SttDictionariesPanel", () => {
  beforeEach(() => {
    let dictionaries: SttDictionary[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (url.endsWith("/api/stt/dictionaries") && !init?.method) {
          return response({ dictionaries });
        }
        if (url.endsWith("/api/stt/dictionaries") && init?.method === "POST") {
          const body = JSON.parse(String(init.body));
          dictionaries = [
            {
              id: "dictionary-safe",
              name: body.name,
              active: true,
              entries: body.entries,
              updated_at: "2026-09-03T12:00:00Z",
            },
          ];
          return response(dictionaries[0]);
        }
        if (
          url.endsWith("/api/stt/dictionaries/dictionary-safe") &&
          init?.method === "PUT"
        ) {
          const body = JSON.parse(String(init.body));
          dictionaries = [
            {
              ...dictionaries[0],
              name: body.name,
              entries: body.entries,
              updated_at: "2026-09-03T12:01:00Z",
            },
          ];
          return response(dictionaries[0]);
        }
        if (
          url.endsWith("/api/stt/dictionaries/dictionary-safe") &&
          init?.method === "DELETE"
        ) {
          dictionaries = [];
          return response({ ok: true });
        }
        return response({ ok: true });
      }),
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("creates all supported owner dictionary entry kinds", async () => {
    const user = userEvent.setup();
    render(
      <SttDictionariesPanel csrf="csrf-safe" onCsrf={vi.fn()} />,
    );

    expect(await screen.findByText("Словари пока не созданы.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Добавить словарь" }));
    await user.clear(screen.getByLabelText("Название"));
    await user.type(screen.getByLabelText("Название"), "Проектный словарь");
    await user.type(
      screen.getByLabelText("Записи — по одной в строке"),
      "term: VoiceOps\nsurname: Иванов\nname: Алёна\nabbreviation: API",
    );
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));

    expect(await screen.findByText("Словарь сохранён.")).toBeInTheDocument();
    expect(screen.getByText("Проектный словарь").closest("span")).toHaveTextContent(
      "Проектный словарь · 4 записи",
    );
    const createCall = vi.mocked(fetch).mock.calls.find(
      ([url, init]) =>
        String(url).endsWith("/api/stt/dictionaries") &&
        init?.method === "POST",
    );
    expect(createCall?.[1]).toMatchObject({
      credentials: "same-origin",
      headers: expect.objectContaining({ "x-csrf-token": "csrf-safe" }),
    });
    expect(JSON.parse(String(createCall?.[1]?.body))).toEqual({
      name: "Проектный словарь",
      entries: [
        { kind: "term", value: "VoiceOps" },
        { kind: "surname", value: "Иванов" },
        { kind: "name", value: "Алёна" },
        { kind: "abbreviation", value: "API" },
      ],
    });
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.filter(
          ([url, init]) =>
            String(url).endsWith("/api/stt/dictionaries") && !init?.method,
        ),
      ).toHaveLength(2),
    );

    await user.click(screen.getByRole("button", { name: "Изменить" }));
    await user.clear(screen.getByLabelText("Название"));
    await user.type(screen.getByLabelText("Название"), "Обновлённый словарь");
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));
    expect(await screen.findByText(/Обновлённый словарь/)).toBeInTheDocument();
    expect(
      vi.mocked(fetch).mock.calls.some(
        ([url, init]) =>
          String(url).endsWith("/api/stt/dictionaries/dictionary-safe") &&
          init?.method === "PUT",
      ),
    ).toBe(true);

    await user.click(screen.getByRole("button", { name: "Удалить" }));
    const dialog = await screen.findByRole("dialog", { name: "Удалить словарь «Обновлённый словарь»?" });
    await user.click(within(dialog).getByRole("button", { name: "Удалить" }));
    expect(await screen.findByText("Словари пока не созданы.")).toBeInTheDocument();
    expect(
      vi.mocked(fetch).mock.calls.some(
        ([url, init]) =>
          String(url).endsWith("/api/stt/dictionaries/dictionary-safe") &&
          init?.method === "DELETE",
      ),
    ).toBe(true);
  });

  it("rejects unknown entry syntax before any mutation", async () => {
    const user = userEvent.setup();
    render(
      <SttDictionariesPanel csrf="csrf-safe" onCsrf={vi.fn()} />,
    );

    await screen.findByText("Словари пока не созданы.");
    await user.click(screen.getByRole("button", { name: "Добавить словарь" }));
    await user.type(
      screen.getByLabelText("Записи — по одной в строке"),
      "secret: raw-provider-value",
    );
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));

    expect(
      screen.getByText(/Укажите название и хотя бы одну строку вида/),
    ).toBeInTheDocument();
    expect(
      vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === "POST"),
    ).toBe(false);
  });
});


const dictionary = (
  id: string,
  name: string,
  values = ["Voice Ops"],
): SttDictionary => ({
  id,
  name,
  active: true,
  entries: values.map((value) => ({ kind: "term", value })),
  updated_at: "2026-09-03T12:00:00Z",
});

async function addDraft(user: ReturnType<typeof userEvent.setup>) {
  const add = screen.getByRole("button", { name: "Добавить словарь" });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  await user.clear(screen.getByLabelText("Название"));
  await user.type(screen.getByLabelText("Название"), "  Новый   набор  ");
  await user.type(screen.getByLabelText("Записи — по одной в строке"), "term: Voice   Ops");
}

describe("dictionary save confirmation", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(["POST", "PUT"])("confirms a lost %s response by reading the committed dictionary", async (method) => {
    const existing = dictionary("existing", "Старый набор");
    let rows = method === "PUT" ? [existing] : [];
    const request = vi.fn((_url: string, init?: RequestInit) => {
      if (!init?.method) return response({ dictionaries: rows });
      const sent = JSON.parse(String(init.body));
      expect(sent).toEqual({
        name: "Новый набор",
        entries: [{ kind: "term", value: "Voice Ops" }],
      });
      rows = [dictionary(method === "PUT" ? "existing" : "new", sent.name)];
      return method === "PUT" ? response({ bad: true }) : Promise.reject(new TypeError("connection lost"));
    });
    vi.stubGlobal("fetch", request);
    const user = userEvent.setup();
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    if (method === "POST") {
      await addDraft(user);
    } else {
      await user.click(await screen.findByRole("button", { name: "Изменить" }));
      await user.clear(screen.getByLabelText("Название"));
      await user.type(screen.getByLabelText("Название"), "  Новый   набор  ");
    }
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));

    expect(await screen.findByText("Сохранённые данные словаря подтверждены.")).toBeInTheDocument();
    expect(screen.getByText("Новый набор")).toBeInTheDocument();
    expect(screen.queryByLabelText("Название")).not.toBeInTheDocument();
    expect(request.mock.calls.filter(([, init]) => init?.method === method)).toHaveLength(1);
    expect(request.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(2);
  });

  it("keeps the draft through an unreadable list and does not treat an existing matching row as a new dictionary", async () => {
    const existing = dictionary("existing", "Новый набор");
    let reads = 0;
    const request = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return response({ detail: "unavailable" }, 503);
      reads++;
      return reads === 2 ? response({}, 503) : response({ dictionaries: [existing] });
    });
    vi.stubGlobal("fetch", request);
    const user = userEvent.setup();
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    await addDraft(user);
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));
    expect(await screen.findByText(/Не удалось проверить сохранение/)).toBeInTheDocument();
    expect(screen.getByLabelText("Записи — по одной в строке")).toHaveValue("term: Voice   Ops");
    expect(screen.queryByRole("button", { name: "Сохранить словарь" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Проверить сохранение" }));

    expect(await screen.findByText(/^Сохранение не подтверждено/)).toBeInTheDocument();
    expect(screen.getByLabelText("Название")).toHaveValue("  Новый   набор  ");
    expect(screen.getByRole("button", { name: "Сохранить словарь" })).toBeEnabled();
    expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(reads).toBe(3);
  });

  it("does not show an empty list after the user closes an unconfirmed draft", async () => {
    let initial = true;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST" || !initial) return response({}, 503);
      initial = false;
      return response({ dictionaries: [] });
    }));
    const user = userEvent.setup();
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    await addDraft(user);
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));
    await screen.findByText(/Не удалось проверить сохранение/);
    await user.click(screen.getByRole("button", { name: "Отмена" }));

    expect(screen.getByRole("button", { name: "Повторить загрузку" })).toBeInTheDocument();
    expect(screen.queryByText("Словари пока не созданы.")).not.toBeInTheDocument();
  });

  it.each([
    [409, "Словарь с таким названием уже существует."],
    [422, "Не удалось сохранить словарь. Проверьте название и записи."],
  ])("keeps an explicit HTTP %d rejection out of the verification flow", async (status, message) => {
    const request = vi.fn((_url: string, init?: RequestInit) =>
      init?.method ? response({ detail: "rejected" }, status) : response({ dictionaries: [] }),
    );
    vi.stubGlobal("fetch", request);
    const user = userEvent.setup();
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    await addDraft(user);
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByLabelText("Название")).toHaveValue("  Новый   набор  ");
    expect(request.mock.calls.filter(([, init]) => !init?.method)).toHaveLength(1);
  });

  it("keeps a confirmed dictionary visible when loading the rest of the list fails", async () => {
    let reads = 0;
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return response(dictionary("saved", "Новый набор"));
      return response(++reads === 1 ? { dictionaries: [] } : {}, reads === 1 ? 200 : 503);
    }));
    const user = userEvent.setup();
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    await addDraft(user);
    await user.click(screen.getByRole("button", { name: "Сохранить словарь" }));

    expect(await screen.findByText("Словарь сохранён. Не удалось обновить остальной список.")).toBeInTheDocument();
    expect(screen.getByText("Новый набор")).toBeInTheDocument();
    expect(screen.queryByLabelText("Название")).not.toBeInTheDocument();
  });

  it("uses Russian inflections for singular, few, plural and compound counts", async () => {
    const counts = [1, 2, 5, 11, 21];
    vi.stubGlobal("fetch", vi.fn(() => response({
      dictionaries: counts.map((count) => dictionary(
        `dictionary-${count}`, `Набор ${count}`,
        Array.from({ length: count }, (_, entry) => `Термин ${entry + 1}`),
      )),
    })));
    render(<SttDictionariesPanel csrf="csrf" onCsrf={vi.fn()} />);

    await screen.findByText("Набор 1");
    for (const label of ["1 запись", "2 записи", "5 записей", "11 записей", "21 запись"]) {
      expect(screen.getByText(`· ${label}`)).toBeInTheDocument();
    }
  });
});
