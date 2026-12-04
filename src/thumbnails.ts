import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createWriteStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { CameraEvent, RingCamera, VideoSearchResult } from "ring-client-api";
import { isCropThumbnail, processThumbnail } from "./detect.js";
import { isSampleThumbnail } from "./thumb-samples.js";

const require = createRequire(import.meta.url);

export interface ThumbnailAsset {
  dingId: string;
  thumbnailUrl: string;
  duration: number | null;
}

export interface ThumbnailDownloadResult {
  dingId: string;
  filePath: string | null;
  duration: number | null;
  status: "downloaded" | "skipped" | "failed" | "missing";
  error?: string;
  cropPath?: string | null;
  peopleCount?: number | null;
  samplePaths?: string[] | null;
}

function sanitizeName(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || "camera";
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function buildThumbnailPath(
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
  const fileName = `${timestamp}_${event.ding_id_str}.jpg`;
  return path.join(outDir, sanitizeName(cameraName), dateDir, "thumbs", fileName);
}

function getFfmpegPath(): string {
  try {
    const installer = require("@ffmpeg-installer/ffmpeg") as {
      path?: string;
    };
    if (installer.path) {
      return installer.path;
    }
  } catch {
    // Fall through.
  }

  try {
    const homebridge = require("ffmpeg-for-homebridge") as string | undefined;
    if (homebridge) {
      return homebridge;
    }
  } catch {
    // Fall through.
  }

  try {
    // ffmpeg-for-homebridge sometimes leaves the binary in .build/
    const nestedBuild = path.join(
      path.dirname(require.resolve("ffmpeg-for-homebridge/package.json")),
      ".build",
      process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
    );
    if (existsSync(nestedBuild)) {
      return nestedBuild;
    }
  } catch {
    // Fall through.
  }

  return "ffmpeg";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function isJpegFile(filePath: string): Promise<boolean> {
  try {
    const handle = await fs.open(filePath, "r");
    try {
      const buffer = Buffer.alloc(3);
      const { bytesRead } = await handle.read(buffer, 0, 3, 0);
      return (
        bytesRead >= 3 &&
        buffer[0] === 0xff &&
        buffer[1] === 0xd8 &&
        buffer[2] === 0xff
      );
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function runFfmpeg(args: string[]): Promise<void> {
  const ffmpeg = getFfmpegPath();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-500)}`));
    });
  });
}

/** Convert a Ring H.264 thumbnail stream (or any video) into a JPEG still. */
export async function convertToJpeg(
  inputPath: string,
  outputPath: string,
  inputFormat?: "h264",
): Promise<void> {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.ffmpeg-partial.jpg`;
  const args = ["-y"];
  if (inputFormat === "h264") {
    args.push("-f", "h264");
  }
  args.push(
    "-i",
    inputPath,
    "-frames:v",
    "1",
    "-update",
    "1",
    "-q:v",
    "3",
    tempPath,
  );
  try {
    await runFfmpeg(args);
    await fs.rename(tempPath, outputPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function downloadUrlToFile(url: string, filePath: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });

  const response = await fetch(url);
  if (response.status === 429) {
    const err = new Error("Rate limited (429) fetching thumbnail");
    (err as Error & { status: number }).status = 429;
    throw err;
  }
  if (!response.ok) {
    const err = new Error(
      `Thumbnail download failed: HTTP ${response.status} ${response.statusText}`,
    );
    (err as Error & { status: number }).status = response.status;
    throw err;
  }
  if (!response.body) {
    throw new Error("Thumbnail download failed: empty response body");
  }

  const tempPath = `${filePath}.partial`;
  try {
    const nodeStream = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream,
    );
    await pipeline(nodeStream, createWriteStream(tempPath));
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * Fetch video search results for a camera/date window and index by ding id.
 * Ring returns H.264 thumbnail streams at thumbnail_url, not JPEGs.
 */
export async function fetchThumbnailAssets(
  camera: RingCamera,
  events: CameraEvent[],
): Promise<Map<string, ThumbnailAsset>> {
  const map = new Map<string, ThumbnailAsset>();
  if (events.length === 0) {
    return map;
  }

  const times = events
    .map((event) => new Date(event.created_at).getTime())
    .filter((value) => Number.isFinite(value));
  if (times.length === 0) {
    return map;
  }

  // Chunk by day for better coverage — videoSearch can truncate large windows.
  const dayMs = 24 * 60 * 60 * 1000;
  const startDay = Math.floor((Math.min(...times) - 60_000) / dayMs) * dayMs;
  const endDay = Math.ceil((Math.max(...times) + 60_000) / dayMs) * dayMs;

  for (let day = startDay; day < endDay; day += dayMs) {
    const response = await camera.videoSearch({
      dateFrom: day,
      dateTo: day + dayMs - 1,
      order: "desc",
    });

    for (const item of response.video_search ?? []) {
      const asset = toThumbnailAsset(item);
      if (asset) {
        map.set(asset.dingId, asset);
      }
    }
  }

  return map;
}

function toThumbnailAsset(item: VideoSearchResult): ThumbnailAsset | null {
  if (!item.ding_id || !item.thumbnail_url) {
    return null;
  }
  return {
    dingId: String(item.ding_id),
    thumbnailUrl: item.thumbnail_url,
    duration: typeof item.duration === "number" ? item.duration : null,
  };
}

async function jpegFromRingThumbnailUrl(
  url: string,
  outputPath: string,
): Promise<void> {
  const rawPath = `${outputPath}.h264`;
  try {
    await downloadUrlToFile(url, rawPath);
    await convertToJpeg(rawPath, outputPath, "h264");
  } finally {
    await fs.unlink(rawPath).catch(() => undefined);
  }
}

async function jpegFromRecordingUrl(
  url: string,
  outputPath: string,
): Promise<void> {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.ffmpeg-partial.jpg`;
  try {
    await runFfmpeg([
      "-y",
      "-i",
      url,
      "-frames:v",
      "1",
      "-update",
      "1",
      "-q:v",
      "3",
      tempPath,
    ]);
    await fs.rename(tempPath, outputPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

async function attachDetection(
  result: ThumbnailDownloadResult,
): Promise<ThumbnailDownloadResult> {
  if (!result.filePath) {
    return result;
  }
  try {
    const detection = await processThumbnail(result.filePath);
    return {
      ...result,
      cropPath: detection.cropPath ? path.resolve(detection.cropPath) : null,
      peopleCount: detection.peopleCount,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(
      `Person detection failed for ${result.filePath}: ${message}`,
    );
    return {
      ...result,
      cropPath: null,
      peopleCount: null,
    };
  }
}

export async function downloadThumbnail(
  camera: RingCamera,
  event: CameraEvent,
  asset: ThumbnailAsset | undefined,
  outDir: string,
  options: { skipExisting?: boolean; maxRetries?: number } = {},
): Promise<ThumbnailDownloadResult> {
  const filePath = buildThumbnailPath(outDir, camera.name, event);
  const duration = asset?.duration ?? null;

  if (options.skipExisting !== false) {
    try {
      const stat = await fs.stat(filePath);
      if (stat.isFile() && stat.size > 0 && (await isJpegFile(filePath))) {
        return attachDetection({
          dingId: event.ding_id_str,
          filePath,
          duration,
          status: "skipped",
        });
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

  if (asset?.thumbnailUrl) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        await jpegFromRingThumbnailUrl(asset.thumbnailUrl, filePath);
        return attachDetection({
          dingId: event.ding_id_str,
          filePath,
          duration,
          status: "downloaded",
        });
      } catch (error) {
        lastError = error;
        const status = (error as { status?: number }).status;
        const retryable = status === 429 || status === 403 || status === 401;
        if (!retryable || attempt === maxRetries) {
          break;
        }
        await sleep(Math.min(15_000, 500 * 2 ** attempt));
      }
    }
  }

  // Fallback: pull first frame from the recording URL.
  try {
    const recordingUrl = await camera.getRecordingUrl(event.ding_id_str);
    await jpegFromRecordingUrl(recordingUrl, filePath);
    return attachDetection({
      dingId: event.ding_id_str,
      filePath,
      duration,
      status: "downloaded",
    });
  } catch (error) {
    lastError = error;
  }

  if (!asset?.thumbnailUrl) {
    return {
      dingId: event.ding_id_str,
      filePath: null,
      duration,
      status: "missing",
      error: lastError instanceof Error ? lastError.message : String(lastError),
    };
  }

  return {
    dingId: event.ding_id_str,
    filePath: null,
    duration,
    status: "failed",
    error: lastError instanceof Error ? lastError.message : String(lastError),
  };
}

export async function downloadThumbnailsForEvents(
  camera: RingCamera,
  events: CameraEvent[],
  outDir: string,
  concurrency = 4,
  hooks: {
    onAssets?: (assets: Map<string, ThumbnailAsset>) => void;
    onResult?: (event: CameraEvent, result: ThumbnailDownloadResult) => void;
  } = {},
): Promise<Map<string, ThumbnailDownloadResult>> {
  const assets = await fetchThumbnailAssets(camera, events);
  hooks.onAssets?.(assets);
  const results = new Map<string, ThumbnailDownloadResult>();
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < events.length) {
      const index = nextIndex++;
      const event = events[index];
      const result = await downloadThumbnail(
        camera,
        event,
        assets.get(event.ding_id_str),
        outDir,
      );
      results.set(event.ding_id_str, result);
      hooks.onResult?.(event, result);
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(events.length, 1)) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

/** Convert any previously saved H.264-as-.jpg files into real JPEGs in place. */
export async function repairThumbnailsUnder(dataDir: string): Promise<number> {
  let converted = 0;

  async function walk(dir: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".jpg")) {
        continue;
      }
      if (isCropThumbnail(entry.name) || isSampleThumbnail(entry.name)) {
        continue;
      }
      if (await isJpegFile(fullPath)) {
        continue;
      }
      const tempRaw = `${fullPath}.h264-repair`;
      try {
        await fs.rename(fullPath, tempRaw);
        await convertToJpeg(tempRaw, fullPath, "h264");
        converted += 1;
      } catch {
        // Restore original if conversion fails.
        try {
          await fs.rename(tempRaw, fullPath);
        } catch {
          // ignore
        }
      } finally {
        await fs.unlink(tempRaw).catch(() => undefined);
      }
    }
  }

  await walk(dataDir);
  return converted;
}
