import { readFile, rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeftrouterVideo } from "./deftrouter.js";

const root = "https://api.deftrouter.com/v1";
const file = `file_${"f".repeat(48)}`;
const id = `task_${"a".repeat(32)}`;
const quote = { model: "seedance-2.0-fast", seconds: 7, usd: 0.295294 };
const options = {
  sourceImage: Buffer.from("first frame"),
  prompt: "  第一帧 🌅 ".repeat(160),
  durationSeconds: 7,
};
const provider = new DeftrouterVideo(undefined, "fixture");

function setup() {
  const mock = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ id: file }));
  vi.stubGlobal("fetch", mock);
  return mock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Deftrouter video", () => {
  it("quotes the exact portrait clip and retries a status read without replaying the order", async () => {
    vi.useFakeTimers();
    const mock = setup()
      .mockResolvedValueOnce(Response.json(quote))
      .mockResolvedValueOnce(Response.json({ id }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: "in_progress" }))
      .mockResolvedValueOnce(Response.json({ status: "completed" }))
      .mockResolvedValueOnce(new Response("clip", { headers: { "content-type": "video/mp4" } }));
    const pending = provider.generate(options);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;
    try {
      expect(result).toMatchObject({ durationSeconds: 7, quotedUsd: quote.usd });
      expect(await readFile(result.filePath, "utf8")).toBe("clip");
    } finally {
      await rm(result.filePath);
    }
    const calls = mock.mock.calls;
    expect(calls.map(([url, init]) => [init?.method, url])).toEqual([
      ["POST", `${root}/uploads/images`],
      ["POST", `${root}/videos/quote`],
      ["POST", `${root}/videos`],
      ["GET", `${root}/videos/${id}`],
      ["GET", `${root}/videos/${id}`],
      ["GET", `${root}/videos/${id}`],
      ["GET", `${root}/videos/${id}/content`],
    ]);
    for (const [, init] of calls) {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture");
      expect(init?.redirect).toBe("error");
    }
    expect(calls[0]?.[1]?.body).toEqual(new Uint8Array(options.sourceImage));
    expect(calls[1]?.[1]?.body).toBe(calls[2]?.[1]?.body);
    expect(JSON.parse(String(calls[2]?.[1]?.body))).toEqual({
      model: quote.model,
      prompt: options.prompt,
      duration: 7,
      resolution: "480p",
      aspect_ratio: "9:16",
      generate_audio: false,
      frame_images: [{ type: "image_url", frame_type: "first_frame", image_url: { url: file } }],
    });
  });

  it.each([
    { usd: 1 },
    { usd: null },
    { model: "other" },
    { seconds: 8 },
  ])("does not submit for a rejected quote %j", async (change) => {
    const mock = setup().mockResolvedValueOnce(Response.json({ ...quote, ...change }));
    await expect(provider.generate(options)).rejects.toThrow("No video submitted");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("does not resubmit after a lost creation response", async () => {
    const mock = setup()
      .mockResolvedValueOnce(Response.json(quote))
      .mockRejectedValueOnce(new TypeError());
    await expect(provider.generate(options)).rejects.toThrow("Check Task Logs");
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it.each([
    "failed",
    "cancelled",
    "completed",
  ])("keeps the ID after %s without a usable clip", async (status) => {
    const mock = setup()
      .mockResolvedValueOnce(Response.json(quote))
      .mockResolvedValueOnce(Response.json({ id }))
      .mockResolvedValueOnce(Response.json({ status }))
      .mockResolvedValueOnce(Response.json({ error: "not an mp4" }));
    await expect(provider.generate(options)).rejects.toThrow(id);
    expect(mock).toHaveBeenCalledTimes(status === "completed" ? 5 : 4);
  });
});

it("returns the accepted task ID after repeated status failures", async () => {
  vi.useFakeTimers();
  const mock = setup()
    .mockResolvedValueOnce(Response.json(quote))
    .mockResolvedValueOnce(Response.json({ id }))
    .mockRejectedValue(new TypeError("offline"));
  const pending = expect(provider.generate(options)).rejects.toThrow(id);
  await vi.advanceTimersByTimeAsync(10_000);
  await pending;
  expect(mock.mock.calls.slice(3).map(([, init]) => init?.method)).toEqual(["GET", "GET", "GET"]);
});

it("rejects unsupported models and durations before uploading any frames", async () => {
  const mock = setup();
  expect(() => new DeftrouterVideo("other", "fixture")).toThrow("seedance-2.0-fast");
  await expect(provider.generate({ ...options, durationSeconds: 3 })).rejects.toThrow("4–15");
  expect(mock).not.toHaveBeenCalled();
});
