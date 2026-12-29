import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { VideoProvider, VideoResult } from "../../schema/providers.js";

const API = "https://api.deftrouter.com/v1";
const MODEL = "seedance-2.0-fast";
export const MAX_CLIP_SECONDS = 15;
export const MAX_USD_PER_SECOND = 0.043;

export class DeftrouterVideo implements VideoProvider {
  readonly supportedDurations = Array.from({ length: MAX_CLIP_SECONDS - 3 }, (_, i) => i + 4);
  private readonly key: string;

  constructor(model = MODEL, apiKey = process.env.DEFTROUTER_API_KEY) {
    if (!apiKey?.trim()) throw new Error("DEFTROUTER_API_KEY is required for video generation");
    if (model !== MODEL) throw new Error(`Deftrouter video currently supports ${MODEL}`);
    this.key = apiKey;
  }

  private async request(path: string, body?: string | Uint8Array<ArrayBuffer>): Promise<Response> {
    const headers = new Headers({ Authorization: `Bearer ${this.key}` });
    if (body !== undefined) {
      headers.set(
        "Content-Type",
        typeof body === "string" ? "application/json" : "application/octet-stream",
      );
    }
    const response = await fetch(API + path, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body,
      signal: AbortSignal.timeout(120_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Deftrouter HTTP ${response.status}`);
    return response;
  }

  private async json(path: string, body?: string | Uint8Array<ArrayBuffer>) {
    const response = await this.request(path, body);
    const data = await response.json().catch(() => null);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Invalid Deftrouter response");
    }
    return data as Record<string, unknown>;
  }

  async generate(opts: Parameters<VideoProvider["generate"]>[0]): Promise<VideoResult> {
    const durationSeconds = opts.durationSeconds ?? 5;
    if (!this.supportedDurations.includes(durationSeconds)) {
      throw new Error("Seedance requires 4–15 whole seconds");
    }
    if (!opts.sourceImage.length) throw new Error("Missing first frame");
    if (opts.negativePrompt) {
      console.warn(`[video] negativePrompt ignored: ${MODEL} does not support it`);
    }

    const { id: file } = await this.json("/uploads/images", new Uint8Array(opts.sourceImage));
    if (typeof file !== "string" || !/^file_[a-zA-Z0-9]+$/.test(file)) {
      throw new Error("Deftrouter did not return an image ID");
    }
    const body = JSON.stringify({
      model: MODEL,
      prompt: opts.prompt,
      duration: durationSeconds,
      resolution: "480p",
      aspect_ratio: opts.aspectRatio ?? "9:16",
      generate_audio: false,
      frame_images: [{ type: "image_url", frame_type: "first_frame", image_url: { url: file } }],
    });
    const quotedUsd = await this.quote(body, durationSeconds);
    const taskId = await this.submit(body);
    await this.waitForCompletion(taskId);
    const filePath = await this.download(taskId);
    return { filePath, durationSeconds, quotedUsd };
  }

  private async quote(body: string, durationSeconds: number): Promise<number> {
    const quote = await this.json("/videos/quote", body);
    if (
      quote.model !== MODEL ||
      quote.seconds !== durationSeconds ||
      typeof quote.usd !== "number" ||
      !Number.isFinite(quote.usd) ||
      quote.usd < 0 ||
      quote.usd > durationSeconds * MAX_USD_PER_SECOND
    ) {
      throw new Error("Invalid or over-budget Deftrouter quote. No video submitted.");
    }

    return quote.usd;
  }

  // An interrupted POST may already have created a paid job. Never replay it.
  private async submit(body: string): Promise<string> {
    try {
      const { id } = await this.json("/videos", body);
      if (typeof id !== "string" || !/^task_[a-zA-Z0-9]{32}$/.test(id)) throw new Error();
      return id;
    } catch {
      throw new Error("Deftrouter submission not confirmed. Check Task Logs before retrying.");
    }
  }

  private async waitForCompletion(taskId: string): Promise<void> {
    const path = `/videos/${taskId}`;
    const deadline = Date.now() + 10 * 60_000;
    let failures = 0;
    while (Date.now() < deadline) {
      let status: unknown;
      try {
        ({ status } = await this.json(path));
        failures = 0;
      } catch {
        if (++failures >= 3) throw new Error(`Check Deftrouter task ${taskId} before retrying`);
        await new Promise((resolve) => setTimeout(resolve, 5000));
        continue;
      }
      if (status === "completed") return;
      if (status !== "queued" && status !== "in_progress") {
        throw new Error(`Deftrouter task ${taskId} did not complete. Check Task Logs.`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw new Error(
      `Timed out waiting for Deftrouter task ${taskId}. Check Task Logs before retrying.`,
    );
  }

  private async download(taskId: string): Promise<string> {
    const filePath = join(tmpdir(), `openreels-${randomUUID()}.mp4`);
    try {
      const response = await this.request(`/videos/${taskId}/content`);
      if (!response.body || response.headers.get("content-type")?.split(";")[0] !== "video/mp4") {
        throw new Error();
      }
      await pipeline(response.body, createWriteStream(filePath, { flags: "wx" }));
      if (!(await stat(filePath)).size) throw new Error();
      return filePath;
    } catch {
      await rm(filePath, { force: true });
      throw new Error(
        `Download failed. Retrieve Deftrouter task ${taskId} instead of resubmitting.`,
      );
    }
  }
}
