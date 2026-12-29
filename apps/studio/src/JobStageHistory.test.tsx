import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { api } from "./apiClient";
import { JobStageHistory, StageHistoryAccess } from "./JobStageHistory";

vi.mock("./apiClient", async importOriginal => ({
  ...await importOriginal<typeof import("./apiClient")>(), api: vi.fn(),
}));
const call = vi.mocked(api);
const id = "4aad1d47-0430-43d5-b183-91d87dd75a2f";
const kind = "transcription";
const row = { id: "event", stage: "provider_request", status: "failed",
  started_at: "2026-12-29T12:10:00Z", duration_ms: 1150, generation: 3,
  source_id: id, part_index: 0, attempt: 2, error_code: "provider_timeout" };
const result = { job_id: id, kind, stages: [row], truncated: false };
function view(jobId = id, allowed = true) {
  return <StageHistoryAccess value={allowed}>
    <JobStageHistory jobId={jobId} kind={kind} />
  </StageHistoryAccess>;
}
function expand() { fireEvent.click(screen.getByText("Время и ошибки этапов")); }

describe("admin stage history", () => {
  beforeEach(() => call.mockReset());

  it("loads on demand only for admins and shows attempts, errors and truncated history", async () => {
    const { rerender } = render(view(id, false));
    expect(screen.queryByText("Время и ошибки этапов")).toBeNull();
    rerender(view());
    expect(call).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({ ...result, truncated: true });
    expand();
    expect(await screen.findByText("provider_timeout")).toBeVisible();
    expect(call).toHaveBeenCalledWith("/diagnostics/job-stages?job_id=" + id + "&kind=transcription&limit=200", expect.anything());
    expect(screen.getByText(/Попытка 2.*Часть 1/)).toBeVisible();
    expect(screen.getByText("1,15 с")).toBeVisible();
    expect(screen.getByText(/Показаны последние/)).toBeVisible();
  });

  it("rejects an unrelated result and retries without exposing raw errors or inventing zero", async () => {
    call.mockResolvedValueOnce({ ...result, job_id: "wrong" }).mockResolvedValueOnce({
      ...result, stages: [{ ...row, status: "interrupted", duration_ms: null, error_code: null }],
    });
    render(view());
    expand();
    expect(await screen.findByRole("alert")).toHaveTextContent("Не удалось");
    expect(screen.queryByText("provider_timeout")).toBeNull();
    fireEvent.click(screen.getByText("Повторить"));
    expect(await screen.findByText("Время не определено")).toBeVisible();
    expect(screen.getByText(/Прервано/)).toBeVisible();
  });

  it("discards a late response after switching jobs", async () => {
    let finish!: (data: unknown) => void;
    call.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ ...result, job_id: "second", stages: [] });
    const { rerender } = render(view());
    expand();
    await waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    rerender(view("second"));
    expect(await screen.findByText(/Нет сохранённых измерений/)).toBeVisible();
    finish(result);
    await waitFor(() => expect(screen.queryByText("provider_timeout")).toBeNull());
  });
});
