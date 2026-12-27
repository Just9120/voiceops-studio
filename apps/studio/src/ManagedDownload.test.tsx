import { describe, it, expect, vi } from "vitest";
import { writeCompleteFile } from "./ManagedDownload";

function transfer(size = 3, saved = 3, fail = false) {
  const close = vi.fn(async () => { if (fail) throw new Error("disk full"); });
  const abort = vi.fn(async () => {});
  const write = vi.fn(async () => {});
  const response = new Response(new Uint8Array([1, 2, 3]), { headers: {
    "Content-Length": String(size), "X-Studio-Download-Receipt": "receipt",
  } });
  const target = { createWritable: async () => ({ close, abort, write }), getFile: async () => ({ size: saved }) };
  return { response, target: target as unknown as FileSystemFileHandle, close, abort, write };
}
describe("managed audio download", () => {
  it("returns a receipt only after writing and closing the complete file", async () => {
    const t = transfer();
    expect(await writeCompleteFile(t.response, t.target)).toBe("receipt");
    expect(t.write).toHaveBeenCalledOnce();
    expect(t.close).toHaveBeenCalledOnce();
  });
  it.each([2, 4])("aborts a 200 body inconsistent with length %i", async size => {
    const t = transfer(size);
    await expect(writeCompleteFile(t.response, t.target)).rejects.toThrow();
    expect(t.abort).toHaveBeenCalledOnce();
    expect(t.close).not.toHaveBeenCalled();
  });
  it("rejects failed close or short readback", async () => {
    for (const t of [transfer(3, 2), transfer(3, 3, true)]) {
      await expect(writeCompleteFile(t.response, t.target)).rejects.toThrow();
    }
  });
  it("refuses ranges and missing receipts", async () => {
    for (const range of [true, false]) {
      const t = transfer();
      if (range) t.response.headers.set("Content-Range", "bytes 0-2/10");
      else t.response.headers.delete("X-Studio-Download-Receipt");
      await expect(writeCompleteFile(t.response, t.target)).rejects.toThrow();
      expect(t.write).not.toHaveBeenCalled();
    }
  });
});
