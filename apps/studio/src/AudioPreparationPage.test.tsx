import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import * as googlePicker from "./googlePicker";
import { AudioPreparationPage } from "./AudioPreparationPage";
beforeEach(() => sessionStorage.clear());

function json(value: unknown) {
  return new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
}

function source(id: string, filename: string, createdAt: string | null) {
  return {
    id,
    project_id: "project-id",
    source_type: "local_upload",
    original_filename: filename,
    mime_type: "audio/wav",
    size_bytes: 100,
    drive_file_url: null,
    upload_status: "uploaded",
    uploaded_at: "2026-08-24T20:00:00Z",
    source_created_at: createdAt,
    source_created_at_provenance: createdAt ? "embedded_media_metadata" : null,
    expires_at: "2027-08-25T20:00:00Z",
    deleted_at: null,
    delete_reason: null,
    created_at: "2026-08-24T20:00:00Z",
    updated_at: "2026-08-24T20:00:00Z",
  };
}

function previewJob(id: string, title: string, sourceIds: string[]) {
  return {
    id,
    status: "preview_queued",
    title,
    options: { output_format: "copy" },
    input_count: sourceIds.length,
    inputs: sourceIds.map((sourceId, position) => ({ position, filename: sourceId, source_type: "local_upload", ephemeral_reference: false })),
    preview: null,
    progress: { percent: 0, stage: "preview_queued" },
    output: null,
    error_code: null,
  };
}

describe("AudioPreparationPage", () => {
  it("loads history only when expanded, retries both pages and restores the preference", async () => {
    localStorage.clear();
    const older = { ...previewJob("older", "Файл из истории", []), status: "cancelled",
      finished_at: "2026-12-01T00:00:00Z", progress: { stage: "cancelled", percent: 0 } };
    const latest = { ...previewJob("latest", "Последний файл", []), status: "completed",
      finished_at: "2026-12-02T00:00:00Z", progress: { stage: "completed", percent: 100 },
      output: { filename: "latest.wav", download_ready: false, source_id: null, google_drive_url: null } };
    const active = { ...previewJob("active", "Текущая задача", []), status: "preview_ready" };
    let firstRequests = 0;
    let nextRequests = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("?view=workspace")) return json({ view: "workspace", jobs: [latest, active] });
      if (url.endsWith("?view=history")) {
        firstRequests += 1;
        return firstRequests === 1 ? new Response(null, { status: 503 }) : json({ jobs: [older], next_cursor: "next" });
      }
      if (url.endsWith("?view=history&cursor=next")) {
        nextRequests += 1;
        return nextRequests === 1 ? new Response(null, { status: 503 }) : json({ jobs: [latest], next_cursor: null });
      }
      throw new Error("Unexpected request");
    }));
    const props = { csrf: "csrf", onCsrf: vi.fn(), userId: "audio-owner" };
    const view = render(<AudioPreparationPage {...props} />);
    const current = await screen.findByRole("button", { name: /Показать задачи/ });
    expect(current).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(current);
    await screen.findByRole("heading", { name: /Последний файл/ });
    expect(screen.getByRole("heading", { name: /Текущая задача/ })).toBeInTheDocument();
    expect(firstRequests).toBe(0);
    await userEvent.click(screen.getByRole("button", { name: "Показать историю" }));
    await userEvent.click(await screen.findByRole("button", { name: "Повторить загрузку" }));
    const list = await screen.findByRole("list", { name: "Завершённые задачи подготовки аудио" });
    expect(within(list).getByText("Файл из истории")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Загрузить ещё" }));
    await userEvent.click(await screen.findByRole("button", { name: "Повторить загрузку" }));
    expect(await within(list).findByText("Последний файл")).toBeVisible();
    expect(screen.getByText(/Больше записей нет/)).toBeVisible();
    expect(list).toHaveFocus();

    view.rerender(<AudioPreparationPage {...props} active={false} />);
    view.rerender(<AudioPreparationPage {...props} active />);
    await waitFor(() => expect(firstRequests).toBe(3));
    view.unmount();
    render(<AudioPreparationPage {...props} />);
    expect(screen.getByRole("button", { name: "Скрыть историю" })).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Файл из истории")).toBeVisible();
    await waitFor(() => expect(firstRequests).toBeGreaterThanOrEqual(4));
    localStorage.clear();
  });

  it("blocks a restored removed source and lets the user clear only unavailable selections", async () => {
    sessionStorage.setItem("studio-form-draft:v1:audio:project-id", JSON.stringify({sourceMode:"studio",selected:["removed-source"]}));
    const fetchMock = vi.fn(async(input: RequestInfo | URL, init?: RequestInit) => {
      const url=String(input).replace(/\?view=workspace$/, "");
      if(url.endsWith("/workspace")) return json({project:{id:"project-id",title:"Studio"}});
      if(url.endsWith("/sources")) return json({sources:[]});
      if(url.endsWith("/audio-preparations") && (init?.method ?? "GET") === "GET") return json({jobs:[], result_cleanup_supported:true});
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch",fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()}/>);
    const clear = await screen.findByRole("button",{name:"Убрать недоступные файлы из плана"});
    expect(screen.getByRole("button",{name:"Проверить файлы и рассчитать"})).toBeDisabled();
    expect(screen.getByText("Недоступный файл")).toBeInTheDocument();
    await userEvent.click(clear);
    expect(screen.queryByText("Недоступный файл")).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([,init])=>(init as RequestInit|undefined)?.method==="POST" && String((init as RequestInit)?.body).includes("removed-source"))).toBe(false);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("opens source recovery for an expired recipe, preserves its boundaries and keeps other results", async () => {
    const expired = {
      ...previewJob("expired", "Старая запись", []),
      status: "completed",
      options: { output_format: "wav", trim_start_seconds: 1100, trim_end_seconds: 2780 },
      progress: { stage: "completed", percent: 100 },
      output: { download_ready: false, export_ready: false, source_id: null, regeneration_required: true, google_drive_url: null },
    };
    const saved = {
      ...expired,
      id: "saved",
      title: "Копия на диске",
      output: { ...expired.output, google_drive_url: "https://drive.google.com/file/d/synthetic/view" },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      expect(init?.method ?? "GET").toBe("GET");
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [expired, saved] });
      throw new Error("Unexpected request: " + url);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);

    const recovery = await screen.findByRole("button", { name: "Проверить исходник: Старая запись" });
    expect(screen.queryByRole("button", { name: /Проверить исходник: Копия на диске/ })).toBeNull();
    expect(screen.getByRole("link", { name: "Открыть в Google Drive" })).toBeInTheDocument();

    await userEvent.click(recovery);
    expect(screen.getByRole("heading", { name: "Исходник недоступен" })).toHaveFocus();
    expect(screen.getByText("Запись не удалось открыть")).toBeInTheDocument();
    expect(screen.getByText("00:18:20–00:46:20")).toBeInTheDocument();
    expect(screen.queryByText(/срок хранения истёк/i)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "К результатам" }));
    expect(screen.getByRole("heading", { name: "Результаты и прогресс" }).closest("section")).toHaveFocus();
    expect(screen.getByRole("link", { name: "Открыть в Google Drive" })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Проверить исходник: Старая запись" }));
    await userEvent.click(screen.getByRole("button", { name: "Выбрать источник" }));
    expect(screen.getByRole("button", { name: "С устройства" })).toHaveFocus();
    expect(fetchMock.mock.calls.filter(([input, init]) => !String(input).endsWith("/workspace") && init?.method === "POST")).toEqual([]);
  });

  it("describes an unavailable saved version without inventing trim boundaries", async () => {
    const failed = {
      ...previewJob("failed", "Сохранённая версия", []),
      status: "failed",
      error_code: "source_version_unavailable",
      progress: { stage: "failed", percent: 0 },
    };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [failed] });
      throw new Error("Unexpected request: " + url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Проверить исходник: Сохранённая версия" }));
    expect(screen.getByText("Сохранённая версия недоступна")).toBeInTheDocument();
    expect(screen.queryByText("Сохранённые границы")).toBeNull();
  });


  it("keeps confirmed progress through one failed poll and opens the exact result after completion", async () => {
    const job = (id: string, title: string) => ({
      ...previewJob(id, title, ["source-1", "source-2"]),
      status: "processing",
      options: { output_format: "wav", trim_start_seconds: 2 },
      preview: { input_duration_seconds: 1680, estimated_output_duration_seconds: 1600, copy_compatible: true },
      progress: { stage: "processing", percent: 78 },
    });
    const first = job("first", "Большая лекция");
    const other = job("other", "Другой файл");
    const result = (item: typeof first) => ({
      ...item,
      status: "completed",
      progress: { stage: "completed", percent: 100 },
      output: { download_ready: true, source_id: "result-" + item.id, google_drive_url: null },
    });
    let polls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [first, other] });
      if (url.endsWith("/other")) return json(result(other));
      if (url.endsWith("/first")) {
        if (++polls === 1) return new Response(null, { status: 503 });
        return json(result(first));
      }
      throw new Error("Unexpected request: " + url);
    }));
    vi.useFakeTimers();
    const page = render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    try {
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Открыть прогресс: Большая лекция" }));
      expect(screen.getByRole("heading", { name: "Аудио готовится" })).toHaveFocus();
      expect(screen.getByText("Склейка и обрезка")).toBeVisible();
      expect(screen.getByRole("progressbar", { name: "Прогресс подготовки аудио" })).toHaveValue(78);
      expect(screen.getByRole("button", { name: "Посмотреть результат" })).toBeDisabled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.getByRole("status")).toHaveTextContent("Прогресс временно недоступен.");
      expect(screen.getByRole("progressbar", { name: "Прогресс подготовки аудио" })).toHaveValue(78);
      expect(screen.getByRole("button", { name: "Посмотреть результат" })).toBeDisabled();

      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.getByRole("heading", { name: "Аудио готово" })).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Посмотреть результат" }));
      expect(screen.getByRole("heading", { name: "Аудио готово" })).toHaveFocus();
      const firstResult = screen.getByRole("heading", { name: "Результат", exact: true }).closest("article")!;
      expect(within(firstResult).getByRole("link", { name: "Скачать WAV" })).toHaveAttribute("href", "/api/audio-preparations/first/download");
      expect(screen.queryByRole("heading", { name: /Другой файл/ })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "К подготовке" }));
      const secondResult = screen.getByRole("heading", { name: /Другой файл/ }).closest("article")!;
      expect(within(secondResult).getByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/other/download");
    } finally {
      page.unmount();
      vi.useRealTimers();
    }
  });

  it("opens progress after start and cancels only that preparation", async () => {
    const ready = {
      ...previewJob("current", "Проверена", ["synthetic"]),
      status: "preview_ready",
      preview: { input_duration_seconds: 10, estimated_output_duration_seconds: 10, copy_compatible: true },
      progress: { stage: "preview_ready", percent: 100 },
    };
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [ready] });
      if (url.endsWith("/current/start") && init?.method === "POST") {
        requests.push("current/start");
        return json({ ...ready, status: "queued", progress: { stage: "queued", percent: 0 } });
      }
      if (url.endsWith("/current/cancel") && init?.method === "POST") {
        requests.push("current/cancel");
        return json({ ...ready, status: "cancelled", progress: { stage: "cancelled", percent: 0 } });
      }
      throw new Error("Unexpected request: " + url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Запустить обработку" }));
    expect(await screen.findByRole("heading", { name: "Аудио готовится" })).toHaveFocus();
    await userEvent.click(screen.getByRole("button", { name: "Отменить работу" }));
    expect(await screen.findByRole("heading", { name: "Обработка отменена" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Отменить работу" })).toBeNull();
    expect(requests).toEqual(["current/start", "current/cancel"]);
    await userEvent.click(screen.getByRole("button", { name: "К подготовке" }));
    expect(screen.getByRole("heading", { name: "Подготовка аудио" })).toHaveFocus();
  });


  it("keeps a prepared download when reopening the focused result", async () => {
    const completed = {
      ...previewJob("prepared", "Запись", ["source"]),
      status: "completed",
      options: { output_format: "wav", trim_start_seconds: 20, trim_end_seconds: 100 },
      progress: { stage: "completed", percent: 100 },
      output: { filename: "Запись.wav", mime_type: "audio/wav", duration_seconds: 80, download_ready: true,
        export_ready: true, source_id: null, regeneration_required: true, google_drive_url: null },
    };
    const mutations: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [completed] });
      if (url.endsWith("/prepared/download") && init?.method === "POST") {
        mutations.push(url);
        return json({ state: "ready", percent: 100 });
      }
      throw new Error("Unexpected request: " + url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Открыть результат: Запись" }));
    expect(screen.getByRole("heading", { name: "Аудио готово" })).toHaveFocus();
    expect(screen.getByText("00:00:20–00:01:40")).toBeVisible();
    expect(screen.getByText("WAV · 1:20")).toBeVisible();
    expect(screen.getByText(/собирает файл при скачивании/)).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: "Подготовить файл для скачивания" }));
    expect(await screen.findByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/prepared/download");
    expect(screen.getByRole("button", { name: "Сохранить в Google Drive" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "К подготовке" }));
    await userEvent.click(screen.getByRole("button", { name: "Открыть результат: Запись" }));
    expect(screen.getByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/prepared/download");
    expect(mutations).toEqual(["/api/audio-preparations/prepared/download"]);
  });

  it("hands off the saved Drive copy when the original has expired", async () => {
    const completed = {
      ...previewJob("drive-only", "Копия записи", ["source"]),
      status: "completed",
      progress: { stage: "completed", percent: 100 },
      output: { filename: "Копия записи.flac", mime_type: "audio/flac", duration_seconds: 99, download_ready: false,
        export_ready: false, source_id: null, regeneration_required: true, google_drive_url: "https://drive.google.com/file/d/synthetic/view" },
    };
    const dispatch = vi.spyOn(window, "dispatchEvent");
    const mutations: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [completed] });
      if (url.endsWith("/drive-only/reuse-source") && init?.method === "POST") {
        mutations.push(url);
        return json(source("synthetic-drive-copy", "Копия записи.flac", null));
      }
      throw new Error("Unexpected request: " + url);
    }));
    try {
      render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Открыть результат: Копия записи" }));
      expect(screen.getByText("Результат доступен в Google Drive.")).toBeVisible();
      expect(screen.getByRole("link", { name: "Открыть в Google Drive" })).toHaveAttribute("href", completed.output.google_drive_url);
      expect(screen.queryByRole("button", { name: "Подготовить файл для скачивания" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Сохранить в Google Drive" })).toBeNull();
      expect(screen.getByRole("button", { name: "Проверить исходник" })).toBeVisible();
      await userEvent.click(screen.getByRole("button", { name: "Расшифровать аудио" }));
      await waitFor(() => expect(dispatch.mock.calls.some(([event]) => event.type === "studio:transcribe-source" &&
        (event as CustomEvent).detail.sourceId === "synthetic-drive-copy")).toBe(true));
      expect(mutations).toEqual(["/api/audio-preparations/drive-only/reuse-source"]);
    } finally {
      dispatch.mockRestore();
    }
  });


  it("exports the focused result to its selected Drive folder and shows the confirmed copy", async () => {
    const completed = {
      ...previewJob("to-drive", "Лекция", ["source"]),
      status: "completed",
      progress: { stage: "completed", percent: 100 },
      output: { download_ready: true, export_ready: true, source_id: "stored", google_drive_url: null },
      output_folder: { id: "configured-folder", name: "Лекции" },
    };
    const queued = { ...completed, progress: { stage: "google_drive_export_queued", percent: 92 } };
    const exported = {
      ...completed,
      output: { ...completed.output, google_drive_url: "https://drive.google.com/file/d/synthetic-export/view" },
    };
    const mutations: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [completed] });
      if (url.endsWith("/to-drive/save-to-drive") && init?.method === "POST") {
        mutations.push(JSON.parse(String(init.body)));
        return json(queued);
      }
      if (url.endsWith("/audio-preparations/to-drive")) return json(exported);
      throw new Error("Unexpected request: " + url);
    }));
    vi.useFakeTimers();
    const page = render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    try {
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Открыть результат: Лекция" }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Повторить сохранение в Google Drive" })); });
      expect(screen.getByRole("button", { name: "Сохраняем в Google Drive…" })).toBeDisabled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.getByRole("link", { name: "Открыть копию в Google Drive" })).toHaveAttribute("href", exported.output.google_drive_url);
      expect(mutations).toEqual([{ folder_id: "configured-folder" }]);
    } finally {
      page.unmount();
      vi.useRealTimers();
    }
  });


  it("restores older results and recovers an individual progress failure", async () => {
    const active = previewJob("active", "Новый файл", []);
    const secondActive = previewJob("second-active", "Ещё один файл", []);
    const completed = (id: string, title: string) => ({
      ...previewJob(id, title, []),
      status: "completed",
      progress: { percent: 100, stage: "completed" },
      output: { download_ready: true, source_id: "out", google_drive_url: null },
    });
    let firstRequest = true;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) {
        return json({ jobs: [active, secondActive, completed("newest", "Готовая запись"), completed("older", "Предыдущая запись")] });
      }
      if (url.endsWith("/second-active")) return json(completed("second-active", "Ещё один файл"));
      if (url.endsWith("/active")) {
        if (firstRequest) {
          firstRequest = false;
          return new Response(null, { status: 503 });
        }
        return json(completed("active", "Новый файл"));
      }
      throw new Error("Unexpected request: " + url);
    }));

    vi.useFakeTimers();
    const page = render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    try {
      await act(async () => {});
      expect(screen.getByRole("heading", { name: /Предыдущая запись/ })).toBeInTheDocument();
      expect(screen.getAllByRole("link", { name: "Скачать файл" })).toHaveLength(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.getByText(/Прогресс временно недоступен/)).toBeInTheDocument();
      const successful = screen.getByRole("heading", { name: /Ещё один файл/ }).closest("article");
      expect(within(successful!).getByRole("link", { name: "Скачать файл" })).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(screen.queryByText(/Прогресс временно недоступен/)).not.toBeInTheDocument();
      expect(screen.getAllByRole("link", { name: "Скачать файл" })).toHaveLength(4);
    } finally {
      page.unmount();
      vi.useRealTimers();
    }
  });

  it("keeps audio settings available when Drive does not confirm the selected source", async () => {
    const picker = vi.spyOn(googlePicker, "openGooglePicker").mockResolvedValue({
      action: "picked",
      docs: [{ id: "drive-audio", name: "Lecture.wav" }],
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      if (url.endsWith("/google/picker/session")) return json({ scope_ready: true });
      if (url.endsWith("/sources/google-picker")) return json({ ok: true });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
      const choose = screen.getByRole("button", { name: "Google Drive", exact: true });
      await waitFor(() => expect(choose).toBeEnabled());
      await userEvent.click(choose);
      expect(await screen.findByText(/Studio не подтвердила добавление/)).toBeInTheDocument();
      expect(choose).toBeEnabled();
      expect(screen.getByRole("heading", { name: "Подготовка аудио" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Формат результата" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Проверить файлы и рассчитать" })).toBeDisabled();
    } finally {
      picker.mockRestore();
    }
  });

  it.each(["source", "folder", "result"])("offers Google recovery after rejected authorization in the %s flow", async (flow) => {
    const ready = { ...previewJob("ready", "Готовое аудио", []), status: "completed", progress: { percent: 100, stage: "completed" }, output: { download_ready: true, source_id: "out", google_drive_url: null } };
    const picker = vi.spyOn(googlePicker, "openGooglePicker").mockResolvedValue({ action: "cancel" });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [ready] });
      if (url.endsWith("/picker/session")) return new Response(JSON.stringify({ detail: "google_reauthorization_required" }), { status: 409 });
      throw new Error(`Unexpected mutation: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await screen.findByRole("heading", { name: "Готовое аудио" });
    if (flow === "folder") await userEvent.click(screen.getByRole("checkbox", { name: "Автоматически сохранить копию в Google Drive" }));
    const label = flow === "source" ? "Google Drive" : flow === "folder" ? "Выбрать папку" : "Сохранить в Google Drive";
    await userEvent.click(screen.getByRole("button", { name: label, exact: true }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Переподключите Google Drive в настройках и повторите выбор.");
    expect(screen.queryByText("google_reauthorization_required")).not.toBeInTheDocument();
    expect(picker).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: label, exact: true })).toBeEnabled();
    if (flow !== "source") expect(screen.getByRole("link", { name: "Скачать файл" })).toBeVisible();
    const navigate = vi.fn();
    window.addEventListener("studio:navigate-settings", navigate);
    await userEvent.click(screen.getByRole("button", { name: "Открыть настройки Google Drive" }));
    expect(navigate.mock.calls[0][0].detail).toEqual({ section: "connections" });
    window.removeEventListener("studio:navigate-settings", navigate);
    expect(screen.getByRole("link", { name: "Скачать файл" })).toBeVisible();
    await userEvent.click(screen.getByRole("checkbox", { name: "Автоматически сохранить копию в Google Drive" }));
    if (flow !== "folder") await userEvent.click(screen.getByRole("checkbox", { name: "Автоматически сохранить копию в Google Drive" }));
    expect(screen.getByRole("checkbox", { name: "Автоматически сохранить копию в Google Drive" })).not.toBeChecked();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/picker/session"))).toHaveLength(1);
  });

  it("reports dialog failure, keeps cancellation quiet and allows a later successful folder selection", async () => {
    vi.spyOn(googlePicker, "openGooglePicker")
      .mockResolvedValueOnce({ action: "error", message: "Не удалось загрузить Google Drive. Повторите попытку." })
      .mockResolvedValueOnce({ action: "cancel" })
      .mockResolvedValueOnce({ action: "picked", docs: [{ id: "folder", name: "Выбранная папка" }] });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      if (url.endsWith("/picker/session")) return json({ access_token: "synthetic", scope_ready: true });
      throw new Error(url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(screen.getByRole("checkbox", { name: "Автоматически сохранить копию в Google Drive" }));
    const choose = screen.getByRole("button", { name: "Выбрать папку", exact: true });
    await waitFor(() => expect(choose).toBeEnabled());
    await userEvent.click(choose);
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось загрузить Google Drive. Повторите попытку.");
    await userEvent.click(choose);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(choose);
    expect(await screen.findByText("Выбранная папка")).toBeVisible();
  });

  it("restores older pending previews and allows cancelling them to release their sources", async () => {
    const pending = { ...previewJob("older-preview", "Подготовка исходного файла", ["source-id"]), status: "preview_ready", progress: { percent: 100, stage: "preview_ready" } };
    const latest = { ...previewJob("latest-result", "Последний результат", []), status: "completed", progress: { percent: 100, stage: "completed" } };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [latest, pending] });
      if (url.endsWith("/older-preview/cancel") && init?.method === "POST") return json({ ...pending, status: "cancelled", progress: { percent: 100, stage: "cancelled" } });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);

    const heading = await screen.findByRole("heading", { name: /Подготовка исходного файла/ });
    const card = heading.closest("article")!;
    await userEvent.click(within(card).getByRole("button", { name: "Отменить" }));
    expect(await within(card).findByText("Отменено")).toBeVisible();
    expect(within(card).queryByRole("button", { name: "Отменить" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith("/older-preview/cancel") && init?.method === "POST")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Отменить" })).not.toBeInTheDocument();
  });

  it("loads the owner workspace, displays the actual source deadline and enables preview after selection", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/api/projects/project-id/sources")) return json({ sources: [{ id: "source-id", project_id: "project-id", source_type: "local_upload", original_filename: "meeting.wav", mime_type: "audio/wav", size_bytes: 100, drive_file_url: null, upload_status: "uploaded", uploaded_at: "2026-08-24T20:00:00Z", source_created_at: "2026-08-24T19:00:00Z", source_created_at_provenance: "embedded_media_metadata", expires_at: "2027-08-25T20:00:00Z", deleted_at: null, delete_reason: null, created_at: "2026-08-24T20:00:00Z", updated_at: "2026-08-24T20:00:00Z" }] });
      if (url.endsWith("/api/projects/project-id/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);

    expect(screen.getByRole("heading", { name: "Подготовка аудио" })).toBeInTheDocument();
    const savedTrigger = screen.getByRole("button", { name: "Из файлов Studio" });
    await waitFor(() => expect(savedTrigger).toBeEnabled());
    expect(screen.queryByRole("dialog", { name: "Файлы в Studio" })).not.toBeInTheDocument();
    await userEvent.click(savedTrigger);
    const source = await screen.findByRole("checkbox", { name: /meeting\.wav/i });
    expect(screen.getByText(/хранится до.*2027/i)).toBeInTheDocument();
    expect(screen.queryByText(/максимум через 24 часа/i)).not.toBeInTheDocument();
    const preview = screen.getByRole("button", { name: "Проверить файлы и рассчитать" });
    expect(screen.getByRole("textbox", { name: /Название результата/ })).toHaveValue("");
    expect(screen.getByPlaceholderText("Имя исходного файла")).toBeInTheDocument();
    expect(screen.getByText(/если оставить поле пустым, используется имя исходного файла/i)).toBeInTheDocument();
    expect(preview).toBeDisabled();
    await userEvent.click(source);
    await userEvent.keyboard("{Escape}");
    expect(savedTrigger).toHaveFocus();
    expect(preview).toBeDisabled();
    await userEvent.click(savedTrigger);
    expect(screen.getByRole("checkbox", { name: /meeting\.wav/i })).not.toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: /meeting\.wav/i }));
    await userEvent.click(screen.getByRole("button", { name: "Добавить файл", exact: true }));
    await waitFor(() => expect(preview).toBeEnabled());
  });

  it("defaults to preserving the source and exposes conversion controls explicitly", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      return json({ jobs: [], result_cleanup_supported: true });
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    const user = userEvent.setup();
    expect(await screen.findByLabelText("Формат результата")).toHaveTextContent("Сохранить исходный формат");
    expect(screen.queryByLabelText("Шаблон файла")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    const preset = screen.getByRole("button", { name: "Пресет", exact: true });
    await user.click(preset);
    expect(screen.getByRole("button", { name: "Без пресета", pressed: true })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Созвон" }));
    await user.keyboard("{Escape}");
    expect(preset).toHaveFocus();
    expect(preset).toHaveTextContent("Без пресета");
    await user.click(preset);
    await user.click(screen.getByRole("button", { name: "Лекция" }));
    await user.click(screen.getByRole("button", { name: "Готово" }));
    expect(screen.getByLabelText("Формат результата")).toHaveTextContent("FLAC");
    expect(screen.getByLabelText("Каналы", { exact: true })).toHaveTextContent("Смешать в моно");
    expect(screen.getByRole("checkbox", { name: "Уменьшить длинные паузы в аудио или видео" })).toBeChecked();
    await user.click(screen.getByText("Дополнительные настройки пауз"));
    expect(screen.getByLabelText(/Что считать тишиной/)).toHaveValue("-45");
    await user.click(screen.getByLabelText("Формат результата"));
    await user.click(screen.getByRole("button", { name: "Сохранить исходный формат" }));
    await user.click(screen.getByRole("button", { name: "Готово" }));
    expect(screen.getByLabelText("Каналы", { exact: true })).toHaveTextContent("Сохранить каналы");
    expect(screen.getByRole("checkbox", { name: "Уменьшить длинные паузы в аудио или видео" })).not.toBeChecked();
  });

  it("submits a friendly naming choice using known creation metadata without exposing template syntax", async () => {
    const calls: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [source("lecture", "Лекция 1. Предмет.flac", "2026-10-06T12:34:56Z")] });
      if (url.endsWith("/audio-preparations") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        calls.push(body);
        return json(previewJob("queued", body.title, body.source_ids));
      }
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await pickSavedFiles([/Лекция 1\. Предмет/]);
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Как назвать файл" }), "dateTime");
    expect(screen.getByText(/Пример имени: 2026-10-06_12-34-56Z_Лекция 1\. Предмет/)).toBeVisible();
    expect(screen.queryByText("{date}_{time}_{title}")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Проверить файлы и рассчитать" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].options).toMatchObject({ output_name_template: "{date}_{time}_{title}" });
  });

  it("renders consistent terminal actions and hands the exact output source to transcriptions", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [{
        id: "audio-job-id",
        status: "completed",
        title: "Готовый файл",
        input_count: 1,
        inputs: [],
        preview: { input_duration_seconds: 10, estimated_output_duration_seconds: 8, copy_compatible: true },
        progress: { percent: 100, stage: "completed" },
        output: { download_ready: true, source_id: "prepared-source-id", google_drive_url: "https://drive.google.com/file/d/safe/view", duration_seconds: 8 },
        error_code: null,
      }] });
      throw new Error(`unexpected request: ${url}`);
    }));
    const listener = vi.fn();
    window.addEventListener("studio:transcribe-source", listener);

    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);

    const download = await screen.findByRole("link", { name: "Скачать файл" });
    expect(download).toHaveClass("button-like", "primary");
    await userEvent.click(
      screen.getByRole("button", { name: "Расшифровать аудио" }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({
      sourceId: "prepared-source-id",
    });
    await userEvent.click(screen.getByRole("button", { name: "Другие действия: Готовый файл" }));
    expect(screen.getByRole("menuitem", { name: "Использовать в новой обработке" })).toBeInTheDocument();
    window.removeEventListener("studio:transcribe-source", listener);
  });

  it("creates independent jobs by default for multiple selected files", async () => {
    const created: Record<string, unknown>[] = [];
    const rows = [
      source("source-a", "anything-a.wav", "2026-08-24T20:00:00Z"),
      source("source-b", "Лекция 1. Предмет, задачи и методы социальной психологии.mp4", "2026-08-24T18:00:00Z"),
      source("source-c", "anything-c.wav", "2026-08-24T19:00:00Z"),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: rows });
      if (url.endsWith("/audio-preparations") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        created.push(body);
        return json(previewJob(`job-${created.length}`, String(body.title), body.source_ids as string[]));
      }
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await pickSavedFiles(rows.map((row) => new RegExp(row.original_filename, "i")));

    expect(screen.getByRole("button", { name: "Режим", exact: true })).toHaveTextContent("Обработать каждый отдельно");
    expect(screen.getByText("Будет создано результатов: 3.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Проверить файлы и рассчитать" }));

    await waitFor(() => expect(created).toHaveLength(3));
    expect(created.map((body) => body.source_ids)).toEqual([["source-b"], ["source-c"], ["source-a"]]);
    expect(created.map((body) => body.title)).toEqual(["Лекция 1. Предмет, задачи и методы социальной психологии", "anything-c", "anything-a"]);
  });

  it("shows and submits an explicit metadata-ordered concatenation plan", async () => {
    let created: Record<string, unknown> | null = null;
    const rows = [
      source("source-a", "arbitrary-z.wav", "2026-08-24T20:00:00Z"),
      source("source-b", "arbitrary-x.wav", "2026-08-24T18:00:00Z"),
      source("source-c", "arbitrary-y.wav", "2026-08-24T19:00:00Z"),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: rows });
      if (url.endsWith("/audio-preparations") && init?.method === "POST") {
        created = JSON.parse(String(init.body));
        return json(previewJob("concat-job", "Обработанное аудио", (created as Record<string, unknown>).source_ids as string[]));
      }
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await pickSavedFiles(rows.map((row) => new RegExp(row.original_filename, "i")));
    await userEvent.click(screen.getByRole("button", { name: "Режим", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Склеить в указанном порядке" }));
    await userEvent.click(screen.getByRole("button", { name: "Готово" }));

    const plan = screen.getByRole("heading", { name: "Порядок склейки" }).parentElement as HTMLElement;
    const items = within(plan).getAllByRole("listitem");
    expect(items[0]).toHaveTextContent("arbitrary-x.wav");
    expect(items[1]).toHaveTextContent("arbitrary-y.wav");
    expect(items[2]).toHaveTextContent("arbitrary-z.wav");
    await userEvent.click(within(plan).getByRole("button", { name: "Переместить файл 1 ниже" }));
    await userEvent.click(screen.getByRole("button", { name: "Проверить файлы и рассчитать" }));

    await waitFor(() => expect(created).not.toBeNull());
    expect(created).toMatchObject({ title: "arbitrary-y", source_ids: ["source-c", "source-b", "source-a"], manual_order: true });
  });

  it("explains an aggregate server size rejection without starting processing", async () => {
    const row = source("source-a", "large.wav", "2026-08-24T20:00:00Z");
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [row] });
      if (url.endsWith("/audio-preparations") && init?.method === "POST") return new Response(JSON.stringify({ detail: { reason: "input_too_large" } }), { status: 422, headers: { "content-type": "application/json" } });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await pickSavedFiles([/large.wav/i]);
    await userEvent.click(screen.getByRole("button", { name: "Проверить файлы и рассчитать" }));
    expect(await screen.findByText("Суммарный размер файлов превышает доступное место для обработки. Выберите меньше файлов.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Запустить обработку" })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/execute"))).toBe(false);
  });

  it("keeps device files browser-local until the user explicitly chooses Studio upload", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await screen.findByRole("heading", { name: "Подготовка аудио" });
    await userEvent.click(screen.getByRole("button", { name: "С устройства", exact: true }));
    expect(screen.queryByText("Где обработать файлы?")).not.toBeInTheDocument();

    await userEvent.upload(
      screen.getByLabelText("Выбрать файлы с устройства"),
      new File(["local bytes"], "private-recording.wav", { type: "audio/wav" }),
    );
    await userEvent.click(screen.getByRole("button", { name: /^Обработать на устройстве/ }));

    expect(screen.getByText(/Выбрано файлов: 1 · обработка на устройстве/i)).toBeInTheDocument();
    expect(
      screen.getByText(/исходные файлы не отправляются в Studio/i),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Формат результата")).toHaveTextContent("WAV");
    expect(screen.getByLabelText("Формат результата")).toBeDisabled();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("local-upload/initiate"))).toBe(false);
  });

  it("discloses the bounded FLAC output precision", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await screen.findByRole("heading", { name: "Подготовка аудио" });

    await userEvent.click(screen.getByLabelText("Формат результата"));
    await userEvent.click(screen.getByRole("button", { name: "FLAC", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Готово" }));

    expect(
      screen.getByText(/FLAC создаётся в 16-bit PCM без lossy-сжатия/i),
    ).toBeInTheDocument();
  });

  it.each([3, 30])("sends the selected %i-day retention only on explicit upload and keeps it after an error", async (days) => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      void init;
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      if (url.endsWith("/local-upload/initiate")) return new Response(JSON.stringify({ detail: "Хранилище временно недоступно" }), { status: 503, headers: { "content-type": "application/json" } });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await screen.findByRole("heading", { name: "Подготовка аудио" });
    const device = screen.getByRole("button", { name: "С устройства", exact: true });
    const localFiles = screen.getByLabelText("Выбрать файлы с устройства");
    const file = new File(["synthetic"], "safe.wav", { type: "audio/wav" });
    await userEvent.click(device);
    await userEvent.upload(localFiles, file);
    await userEvent.click(screen.getByRole("button", { name: /^Обработать в Studio/ }));
    const initiations = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/local-upload/initiate"));
    const auto = screen.getByRole("checkbox", { name: /Удалять после подтверждённого/ });
    expect(auto).toBeChecked();
    await userEvent.click(auto);
    const retention = screen.getByRole("combobox", { name: "Хранить исходники аудио" });
    expect(retention).toHaveValue("7");
    expect(within(retention).getAllByRole("option").map((option) => (option as HTMLOptionElement).value)).toEqual(["3", "7", "30"]);
    await userEvent.selectOptions(retention, String(days));
    expect(initiations()).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Загрузить в Studio", exact: true }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Не удалось загрузить файлы: safe.wav:/);
    expect(initiations()).toHaveLength(1);
    expect(JSON.parse(String(initiations()[0][1]?.body))).toMatchObject({
      original_filename: file.name, reference_class: "audio_processing", retention_days: days, auto_delete_after_result: false,
    });
    await userEvent.click(device);
    await userEvent.upload(localFiles, file);
    await userEvent.click(screen.getByRole("button", { name: /^Обработать в Studio/ }));
    expect(screen.getByRole("combobox", { name: "Хранить исходники аудио" })).toHaveValue(String(days));
    expect(initiations()).toHaveLength(1);
  });

  it("exposes four keyboard-accessible inline source entries and isolates direct Drive upload from processing controls", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/api/transcriptions/workspace")) return json({ project: { id: "project-id", title: "Транскрибации" }, created: false });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await screen.findByRole("heading", { name: "Подготовка аудио" });

    const entries = screen.getByRole("group", { name: "Добавить файлы" });
    await waitFor(() => expect(within(entries).getByRole("button", { name: "Google Drive" })).toBeEnabled());
    expect(within(entries).getAllByRole("button")).toHaveLength(4);
    const device = within(entries).getByRole("button", { name: "С устройства" });
    device.focus();
    await userEvent.tab();
    expect(within(entries).getByRole("button", { name: "Google Drive" })).toHaveFocus();
    await userEvent.tab();
    expect(within(entries).getByRole("button", { name: "Яндекс Диск" })).toHaveFocus();
    await userEvent.tab();
    expect(within(entries).getByRole("button", { name: "Из файлов Studio" })).toHaveFocus();
    device.focus();
    await userEvent.keyboard("{Enter}");
    expect(device).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Где обработать файлы?")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Выбрать файлы с устройства"), {
      target: { files: [new File(["wav"], "cancel.wav", { type: "audio/wav" })] },
    });
    expect(device).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Где обработать файлы?")).toHaveFocus();
    expect(screen.getByRole("button", { name: /^Обработать на устройстве/ })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: /^Обработать в Studio/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Удалять после подтверждённого/ }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Хранить исходники аудио" }), "30");
    await userEvent.click(screen.getByRole("button", { name: "Назад", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Отмена", exact: true }));
    expect(device).toHaveFocus();
    expect(device).toHaveAttribute("aria-expanded", "false");
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/local-upload/"))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: "Копировать файлы в Google Drive", exact: true }));
    expect(screen.getByRole("heading", { name: "Загрузить исходные файлы без обработки" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Подготовка", exact: true })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "К подготовке" }));
    expect(screen.getByRole("heading", { name: "Подготовка", exact: true })).toBeInTheDocument();
  });
});


async function pickSavedFiles(names: RegExp[]) {
  const trigger = screen.getByRole("button", { name: "Из файлов Studio" });
  await waitFor(() => expect(trigger).toBeEnabled());
  await userEvent.click(trigger);
  const picker = screen.getByRole("dialog", { name: "Файлы в Studio" });
  for (const name of names) await userEvent.click(await within(picker).findByRole("checkbox", { name }));
  await userEvent.click(within(picker).getByRole("button", { name: names.length === 1 ? "Добавить файл" : "Добавить файлы", exact: true }));
}

describe("audio UX regression", () => {
  it("recovers persisted legacy audio without creating another processing job", async () => {
    const stuck = { ...previewJob("stuck", "Практика №48", []), status: "processing", progress: { stage: "google_drive_upload", percent: 92 }, recoverable_output: true };
    const recovered = { ...stuck, status: "completed", recoverable_output: false, output: { download_ready: true, source_id: "ready-source", google_drive_url: null } };
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [stuck] });
      if (url.endsWith("/recover-output") && init?.method === "POST") { posts.push(url); return json(recovered); }
      throw new Error(url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Восстановить готовый файл" }));
    expect(await screen.findByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/stuck/download");
    expect(screen.getByRole("button", { name: "Расшифровать аудио" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Восстановить готовый файл" })).not.toBeInTheDocument();
    expect(posts).toEqual(["/api/audio-preparations/stuck/recover-output"]);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("keeps empty/minus drafts and sends comma/point decimals as numbers only after validation", async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [source("s", "Лекция.wav", null)] });
      if (url.endsWith("/audio-preparations") && init?.method === "POST") {
        const body = JSON.parse(String(init.body)); requests.push(body);
        return json(previewJob("job", "Лекция", ["s"]));
      }
      if (url.endsWith("/audio-preparations")) return json({ jobs: [], result_cleanup_supported: true });
      throw new Error(url);
    }));
    const user = userEvent.setup();
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await pickSavedFiles([/Лекция.wav/]);
    await user.click(screen.getByRole("checkbox", { name: "Уменьшить длинные паузы в аудио или видео" }));
    await user.click(screen.getByText("Дополнительные настройки пауз"));
    const threshold = screen.getByLabelText(/Что считать тишиной/);
    const minimum = screen.getByLabelText("Минимальная пауза, сек");
    const keep = screen.getByLabelText("Сколько паузы оставить, сек");
    const submit = screen.getByRole("button", { name: "Проверить файлы и рассчитать" });
    await user.clear(threshold);
    expect(threshold).toHaveValue("");
    await user.type(threshold, "-");
    expect(threshold).toHaveValue("-");
    await user.click(screen.getByText("Дополнительные настройки пауз"));
    expect(threshold.closest("details")).not.toHaveAttribute("open");
    await user.click(submit);
    expect(requests).toHaveLength(0);
    expect(threshold.closest("details")).toHaveAttribute("open");
    expect(screen.getByText(/введите число от −60 до −10/)).toBeVisible();
    expect(threshold).toHaveFocus();
    expect(threshold).toHaveAttribute("aria-invalid", "true");
    expect(threshold).toHaveAttribute("aria-describedby", "audio-threshold-error");
    expect(screen.getByRole("alert")).toHaveTextContent(/введите число от −60 до −10/);
    await user.type(threshold, "40.5");
    expect(threshold).toHaveValue("-40,5");
    expect(threshold).toHaveAttribute("aria-invalid", "false");
    await user.clear(minimum); await user.type(minimum, "1,2");
    await user.clear(keep); await user.type(keep, "0.35");
    expect(keep).toHaveValue("0,35");
    await user.click(submit);
    await waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0].options).toMatchObject({ silence_threshold_db: -40.5, silence_min_duration_seconds: 1.2, silence_keep_duration_seconds: 0.35 });
  });

  it("saves a completed download through the same folder picker, keeps download and polls the durable export", async () => {
    const picker = vi.spyOn(googlePicker, "openGooglePicker").mockResolvedValue({ action: "picked", docs: [{ id: "chosen-folder", name: "Результаты" }] });
    const saved = { ...previewJob("ready", "Готовое аудио", []), status: "completed", progress: { percent: 100, stage: "completed" }, output: { download_ready: true, source_id: "ready-source", google_drive_url: null } };
    const posts: unknown[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [saved] });
      if (url.endsWith("/picker/session")) return json({ access_token: "synthetic", scope_ready: true });
      if (url.endsWith("/ready/save-to-drive")) {
        posts.push(JSON.parse(String(init?.body)));
        return json({ ...saved, progress: { percent: 0, stage: "google_drive_export_queued" } });
      }
      if (url.endsWith("/ready")) return json({ ...saved, output: { ...saved.output, google_drive_url: "https://drive.google.com/file/d/result/view" } });
      throw new Error(url);
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Сохранить в Google Drive" }));
    expect(picker.mock.calls[0][0]).toBe("output-folder");
    expect(posts).toEqual([{ folder_id: "chosen-folder" }]);
    expect(screen.getByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/ready/download");
    expect(screen.getByRole("button", { name: "Сохраняем в Google Drive…" })).toBeDisabled();
    await waitFor(() => expect(screen.queryByRole("button", { name: "Сохраняем в Google Drive…" })).not.toBeInTheDocument(), { timeout: 3000 });
    expect(screen.getByRole("link", { name: "Открыть копию в Google Drive" })).toHaveAttribute("href", "https://drive.google.com/file/d/result/view");
    await userEvent.click(screen.getByRole("button", { name: "Другие действия: Готовое аудио" }));
    expect(screen.getByRole("menuitem", { name: "Открыть в Google Drive" })).toHaveAttribute("href", "https://drive.google.com/file/d/result/view");
  });

  it("picker cancellation makes no export and an unconfirmed export retries its original destination", async () => {
    const picker = vi.spyOn(googlePicker, "openGooglePicker").mockResolvedValue({ action: "cancel" });
    const ready = { ...previewJob("ready", "Аудио", []), status: "completed", progress: { percent: 100, stage: "completed" }, output: { download_ready: true, source_id: "out", google_drive_url: null } };
    const posts: unknown[] = [];
    let failed = false;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [{ ...ready, ...(failed ? { progress: { percent: 100, stage: "google_drive_export_failed" }, output_folder: { id: "original", name: "Папка" } } : {}) }] });
      if (url.endsWith("/picker/session")) return json({ access_token: "synthetic", scope_ready: true });
      if (url.endsWith("/save-to-drive")) { posts.push(JSON.parse(String(init?.body))); return json(ready); }
      throw new Error(url);
    }));
    const view = render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Сохранить в Google Drive" }));
    expect(posts).toHaveLength(0);
    view.unmount(); failed = true;
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Повторить сохранение в Google Drive" }));
    expect(posts).toEqual([{ folder_id: "original" }]);
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it("explains a modified Drive copy without suggesting reconnect and keeps download available", async () => {
    const ready = { ...previewJob("ready", "Аудио", []), status: "completed",
      error_code: "output_copy_changed", progress: { percent: 100, stage: "google_drive_export_failed" },
      output_folder: { id: "original", name: "Материалы" },
      output: { download_ready: true, source_id: "out", google_drive_url: null } };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [ready] });
      throw new Error("Unexpected request");
    }));
    render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
    expect(await screen.findByText(/Копия на Google Drive изменена и не была перезаписана/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Скачать файл" })).toHaveAttribute("href", "/api/audio-preparations/ready/download");
    expect(screen.queryByText(/Проверьте подключение Google Drive и повторите/)).not.toBeInTheDocument();
  });
  it("hands a regenerated result through a confirmed Drive copy without an S3 output Source", async () => {
    const ready = { ...previewJob("ready", "Готовая лекция", []), status: "completed", progress: { percent: 100, stage: "completed" },
      output: { download_ready: true, export_ready: true, regeneration_required: true, source_id: null, google_drive_url: null } };
    const queued = { ...ready, progress: { percent: 0, stage: "google_drive_export_queued" }, output_folder: { id: "folder", name: "Материалы" } };
    const saved = { ...queued, progress: { percent: 100, stage: "completed" }, output: { ...ready.output, google_drive_url: "https://drive.google.com/file/d/prepared/view" } };
    vi.spyOn(googlePicker, "openGooglePicker").mockResolvedValue({ action: "picked", docs: [{ id: "folder", name: "Материалы", mimeType: "application/vnd.google-apps.folder" }] });
    const posts: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input).replace(/\?view=workspace$/, "");
      if (url.endsWith("/workspace")) return json({ project: { id: "project-id", title: "Studio" } });
      if (url.endsWith("/sources")) return json({ sources: [] });
      if (url.endsWith("/audio-preparations")) return json({ jobs: [ready] });
      if (url.endsWith("/picker/session")) return json({ access_token: "synthetic", api_key: "test", app_id: "test", scope_ready: true });
      if (url.endsWith("/save-to-drive")) { posts.push(url); return json(queued); }
      if (url.endsWith("/reuse-source")) { posts.push(url); return json(source("drive-input", "Готовая лекция.flac", null)); }
      if (url.endsWith("/audio-preparations/ready")) return json(saved);
      throw new Error(`Unexpected call: ${url}`);
    }));
    const handoff = vi.fn();
    window.addEventListener("studio:transcribe-source", handoff);
    try {
      render(<AudioPreparationPage csrf="csrf" onCsrf={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Расшифровать аудио" }));
      expect(screen.getByRole("status")).toHaveTextContent("Сохраняем копию в Google Drive для передачи");
      await waitFor(() => expect(handoff).toHaveBeenCalledTimes(1), { timeout: 3000 });
      expect(handoff.mock.calls[0][0].detail).toEqual({ sourceId: "drive-input" });
      expect(posts).toEqual(["/api/audio-preparations/ready/save-to-drive", "/api/audio-preparations/ready/reuse-source"]);
      expect(screen.getByRole("button", { name: "Подготовить файл для скачивания" })).toBeEnabled();
    } finally { window.removeEventListener("studio:transcribe-source", handoff); }
  });

});
