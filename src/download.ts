import { createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import type { CameraEvent, RingCamera } from "ring-client-api";

export interface DownloadOptions {
  outDir: string;
  concurrency?: number;
  maxRetries?: number;
  delayMs?: number;
  skipExisting?: boolean;
  /** Called with bytes received so far; `total` is null if the server sent no Content-Length. */
  onProgress?: (received: number, total: number | null) => void;
}

export interface DownloadResult {
  dingId: string;
  cameraId: number;
  cameraName: string;
  filePath: string | null;
  status: "downloaded" | "skipped" | "failed" | "no_recording";
  error?: string;
}

function sanitizeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "camera";
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function buildRecordingPath(
  outDir: string,
  cameraName: string,
  event: CameraEvent,
): string {
  const created = new Date(event.created_at);
  const dateDir = Number.isNaN(created.getTime())
    ? "unknown-date"
    : `${created.getUTCFullYear()}-${pad(created.getUTCMonth() + 1)}-${pad(created.getUTCDate())}`;
  const timestamp = Number.isNaN(created.getTime())
    ? "unknown"
    : created.toISOString().replace(/[:.]/g, "-");
  const fileName = `${timestamp}_${event.ding_id_str}.mp4`;
  return path.join(outDir, sanitizeName(cameraName), dateDir, fileName);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function downloadUrlToFile(
  url: string,
  filePath: string,
  onProgress?: (received: number, total: number | null) => void,
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  const response = await fetch(url);
  if (response.status === 429) {
    const err = new Error(`Rate limited (429) fetching recording`);
    (err as Error & { status: number }).status = 429;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(
      `Recording download failed: HTTP ${response.status} ${response.statusText}`,
    );
    (err as Error & { status: number }).status = response.status;
    throw err;
  }
  if (!response.body) {
    throw new Error("Recording download failed: empty response body");
  }

  const tempPath = `${filePath}.partial`;
  try {
    const nodeStream = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream,
    );
    const contentLength = Number(response.headers.get("content-length"));
    const total =
      Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
    let received = 0;
    onProgress?.(0, total);
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        onProgress?.(received, total);
        callback(null, chunk);
      },
    });
    await pipeline(nodeStream, counter, createWriteStream(tempPath));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function downloadRecording(
  camera: RingCamera,
  event: CameraEvent,
  options: DownloadOptions,
): Promise<DownloadResult> {
  const filePath = buildRecordingPath(options.outDir, camera.name, event);
  const base: Omit<DownloadResult, "status" | "error" | "filePath"> & {
    filePath: string;
  } = {
    dingId: event.ding_id_str,
    cameraId: camera.id,
    cameraName: camera.name,
    filePath,
  };

  if (event.recording_status !== "ready" && event.recording_status !== "audio_ready") {
    return {
      ...base,
      filePath: null,
      status: "no_recording",
      error: `recording_status=${event.recording_status}`,
    };
  }

  if (options.skipExisting !== false) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile() && stat.size > 0) {
        return { ...base, status: "skipped" };
      }
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code !== "ENOENT") {
        throw error;
      }
    }
  }

  const maxRetries = options.maxRetries ?? 3;
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const url = await camera.getRecordingUrl(event.ding_id_str);
      await downloadUrlToFile(url, filePath, options.onProgress);
      return { ...base, status: "downloaded" };
    } catch (error) {
      lastError = error;
      const status = (error as { status?: number }).status;
      const retryable = status === 429 || status === 403 || status === 401;
      if (!retryable || attempt === maxRetries) {
        break;
      }
      const backoff = Math.min(30_000, 1000 * 2 ** attempt);
      await sleep(backoff);
    }
  }

  const message =
    lastError instanceof Error ? lastError.message : String(lastError);
  return {
    ...base,
    filePath: null,
    status: "failed",
    error: message,
  };
}

export interface DownloadRecordingsHooks {
  onProgress?: (index: number, received: number, total: number | null) => void;
  onResult?: (
    index: number,
    result: DownloadResult,
  ) => void | Promise<void>;
}

export async function downloadRecordings(
  items: Array<{ camera: RingCamera; event: CameraEvent }>,
  options: Omit<DownloadOptions, "onProgress">,
  hooks: DownloadRecordingsHooks = {},
): Promise<DownloadResult[]> {
  const concurrency = Math.max(1, options.concurrency ?? 2);
  const delayMs = options.delayMs ?? 250;
  const results: DownloadResult[] = new Array(items.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      const item = items[index];
      results[index] = await downloadRecording(item.camera, item.event, {
        ...options,
        onProgress: (received, total) => hooks.onProgress?.(index, received, total),
      });
      await hooks.onResult?.(index, results[index]);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () =>
    worker(),
  );
  await Promise.all(workers);
  return results;
}
