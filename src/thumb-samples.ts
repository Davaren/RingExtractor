import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";
import {
  processThumbnail,
  scorePeople,
  type DetectSidecar,
  type ProcessThumbnailResult,
} from "./detect.js";

const require = createRequire(import.meta.url);

export const SAMPLE_PERCENTS = [0.01, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9] as const;
export const SAMPLE_LABELS = ["01", "10", "20", "30", "40", "50", "60", "70", "80", "90"] as const;

export interface VideoSampleResult extends ProcessThumbnailResult {
  samplePaths: string[];
  bestLabel: string | null;
  /** Pose crop (pNN.crop.jpg) of the highest-labelled sample frame with a detected person. */
  lastValidCropPath: string | null;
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
  return "ffmpeg";
}

export function sampleFramePath(thumbnailPath: string, label: string): string {
  return thumbnailPath.replace(/\.jpe?g$/i, `.p${label}.jpg`);
}

export function isSampleThumbnail(filePath: string): boolean {
  return /\.p\d{2}(\.crop)?\.jpe?g$/i.test(path.basename(filePath));
}

export function samplePathsFor(thumbnailPath: string): string[] {
  return SAMPLE_LABELS.map((label) => sampleFramePath(thumbnailPath, label));
}

export function scoreDetections(
  people: DetectSidecar["people"],
): number {
  return scorePeople(people);
}

async function runFfmpeg(args: string[]): Promise<string> {
  const ffmpeg = getFfmpegPath();
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stderr);
        return;
      }
      reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-500)}`));
    });
  });
}

export async function probeVideoDurationSeconds(
  videoPath: string,
): Promise<number> {
  const stderr = await new Promise<string>((resolve, reject) => {
    const child = spawn(
      getFfmpegPath(),
      ["-hide_banner", "-i", videoPath],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let out = "";
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", reject);
    // ffmpeg -i exits non-zero without an output file; still prints Duration.
    child.on("close", () => resolve(out));
  });
  const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) {
    throw new Error(`Could not probe duration for ${videoPath}`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const total = hours * 3600 + minutes * 60 + seconds;
  if (!(total > 0)) {
    throw new Error(`Invalid duration for ${videoPath}`);
  }
  return total;
}

export async function extractFrameAtPercent(
  videoPath: string,
  durationSec: number,
  percent: number,
  outputPath: string,
): Promise<void> {
  const seek = Math.max(0, Math.min(durationSec * percent, durationSec - 0.05));
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const tempPath = `${outputPath}.ffmpeg-partial.jpg`;
  try {
    await runFfmpeg([
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      seek.toFixed(3),
      "-i",
      videoPath,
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

async function readSidecarPeople(
  framePath: string,
): Promise<DetectSidecar["people"]> {
  const sidecarPath = framePath.replace(/\.jpe?g$/i, ".detect.json");
  try {
    const raw = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as DetectSidecar;
    return Array.isArray(raw.people) ? raw.people : [];
  } catch {
    return [];
  }
}

function lastValidSampleCropPath(
  rows: Array<{ cropPath: string | null; peopleCount: number }>,
): string | null {
  // Rows are in SAMPLE_LABELS order, so the last one with a person and crop is the highest pNN.
  return rows.filter((row) => row.peopleCount > 0 && row.cropPath).at(-1)?.cropPath ?? null;
}

/** `Screenshot YYYY-MM-DD HHMMSS.png` from a thumbnail's UTC capture timestamp; copy 2+ gets ` (n)`. */
export function screenshotNameFor(thumbnailPath: string, copy = 1): string {
  const match = path
    .basename(thumbnailPath)
    .match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/);
  if (!match) {
    throw new Error(`Cannot read capture time from ${thumbnailPath}`);
  }
  const suffix = copy > 1 ? ` (${copy})` : "";
  return `Screenshot ${match[1]} ${match[2]}${match[3]}${match[4]}${suffix}.png`;
}

/** Hover cycle uses pose crops only (never full-frame fallbacks). */
function cropSamplePaths(
  rows: Array<{ label: string; cropPath: string | null }>,
): string[] {
  const byLabel = new Map(rows.map((row) => [row.label, row.cropPath]));
  const paths: string[] = [];
  for (const label of SAMPLE_LABELS) {
    const crop = byLabel.get(label);
    if (crop) {
      paths.push(path.resolve(crop));
    }
  }
  return paths;
}

/**
 * Extract frames at 1% and 10–90% of the clip, pose-crop each frame that has a person, pick
 * the best crop for the resting thumb, and store only crop paths for hover.
 */
export async function processVideoSamples(options: {
  videoPath: string;
  thumbnailPath: string;
  force?: boolean;
}): Promise<VideoSampleResult> {
  const { videoPath, thumbnailPath, force = false } = options;
  const primaryCrop = thumbnailPath.replace(/\.jpe?g$/i, ".crop.jpg");

  if (!force) {
    const existing = SAMPLE_LABELS.map((label) => {
      const frame = sampleFramePath(thumbnailPath, label);
      const sidecar = frame.replace(/\.jpe?g$/i, ".detect.json");
      return { label, frame, sidecar, ready: existsSync(sidecar) && existsSync(frame) };
    });
    if (existing.every((item) => item.ready)) {
      const rows: Array<{
        label: string;
        framePath: string;
        cropPath: string | null;
        peopleCount: number;
        score: number;
      }> = [];
      for (const item of existing) {
        const crop = item.frame.replace(/\.jpe?g$/i, ".crop.jpg");
        const cropExists = existsSync(crop);
        const people = await readSidecarPeople(item.frame);
        rows.push({
          label: item.label,
          framePath: item.frame,
          cropPath: cropExists ? crop : null,
          peopleCount: people.length,
          score: scoreDetections(people),
        });
      }
      const samplePaths = cropSamplePaths(rows);
      const best = [...rows].sort((a, b) => b.score - a.score)[0];
      const hasPerson = Boolean(best && best.score > 0 && best.cropPath);
      return {
        thumbnailPath,
        cropPath: hasPerson
          ? path.resolve(best!.cropPath!)
          : existsSync(primaryCrop)
            ? path.resolve(primaryCrop)
            : null,
        peopleCount: hasPerson ? best!.peopleCount : 0,
        samplePaths,
        bestLabel: hasPerson ? best!.label : null,
        lastValidCropPath: lastValidSampleCropPath(rows),
        status: "skipped",
      };
    }
  }

  // Ring's reported duration can exceed the file's real length, which makes
  // late seeks (e.g. 90%) produce no frame, so always probe the file itself.
  const duration = await probeVideoDurationSeconds(videoPath);

  const scored: Array<{
    label: string;
    framePath: string;
    cropPath: string | null;
    peopleCount: number;
    score: number;
  }> = [];

  for (let i = 0; i < SAMPLE_PERCENTS.length; i++) {
    const percent = SAMPLE_PERCENTS[i]!;
    const label = SAMPLE_LABELS[i]!;
    const framePath = sampleFramePath(thumbnailPath, label);
    await extractFrameAtPercent(videoPath, duration, percent, framePath);
    const detection = await processThumbnail(framePath, { force: true });
    const people = await readSidecarPeople(framePath);
    scored.push({
      label,
      framePath,
      cropPath: detection.cropPath,
      peopleCount: detection.peopleCount,
      score: scoreDetections(people),
    });
  }

  const best = [...scored].sort((a, b) => b.score - a.score)[0]!;
  const hasPerson = best.score > 0 && Boolean(best.cropPath);
  const samplePaths = cropSamplePaths(scored);

  if (hasPerson && best.cropPath) {
    await fs.copyFile(best.cropPath, primaryCrop);
  } else {
    await fs.unlink(primaryCrop).catch(() => undefined);
  }

  return {
    thumbnailPath,
    cropPath: hasPerson ? path.resolve(primaryCrop) : null,
    peopleCount: hasPerson ? best.peopleCount : 0,
    samplePaths,
    bestLabel: hasPerson ? best.label : null,
    lastValidCropPath: lastValidSampleCropPath(scored),
    status: hasPerson ? "processed" : "no_person",
  };
}

/** Videos with a Ring thumbnail (`thumbs/<name>.jpg`) that have no events.json record. */
async function findVideosMissingFromIndex(
  dataDir: string,
  indexedVideos: Set<string>,
): Promise<Array<{ file_path: string; thumbnail_path: string }>> {
  const relPaths = await fs.readdir(dataDir, { recursive: true });
  const found: Array<{ file_path: string; thumbnail_path: string }> = [];
  for (const rel of relPaths) {
    if (!rel.endsWith(".mp4")) {
      continue;
    }
    const videoPath = path.resolve(dataDir, rel);
    if (indexedVideos.has(videoPath)) {
      continue;
    }
    const thumbnailPath = path.join(
      path.dirname(videoPath),
      "thumbs",
      `${path.basename(rel, ".mp4")}.jpg`,
    );
    if (existsSync(thumbnailPath)) {
      found.push({ file_path: videoPath, thumbnail_path: thumbnailPath });
    }
  }
  return found;
}

/**
 * Prefer video multi-sample detection when a recording exists; otherwise fall
 * back to single-frame detection on the Ring thumbnail.
 */
export async function detectEventsUnder(
  dataDir: string,
  options: {
    force?: boolean;
    concurrency?: number;
    onResult?: (result: VideoSampleResult | ProcessThumbnailResult) => void;
  } = {},
): Promise<{
  processed: number;
  skipped: number;
  noPerson: number;
  failed: number;
  results: ProcessThumbnailResult[];
  screenshotPaths: string[];
}> {
  const indexPath = path.join(dataDir, "events.json");
  let records: Array<{
    file_path?: string | null;
    thumbnail_path?: string | null;
  }> = [];
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    records = Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") {
      throw error;
    }
  }

  const indexedJobs = records.filter(
    (r) => typeof r.thumbnail_path === "string" && r.thumbnail_path.length > 0,
  );
  const indexedVideos = new Set(
    records.flatMap((r) => (r.file_path ? [path.resolve(r.file_path)] : [])),
  );
  const jobs = [
    ...indexedJobs,
    ...(await findVideosMissingFromIndex(dataDir, indexedVideos)),
  ];

  const concurrency = Math.max(1, options.concurrency ?? 1);
  const results: ProcessThumbnailResult[] = [];
  let processed = 0;
  let skipped = 0;
  let noPerson = 0;
  let failed = 0;
  let nextIndex = 0;
  const validVideos: VideoSampleResult[] = [];

  async function worker(): Promise<void> {
    while (nextIndex < jobs.length) {
      const index = nextIndex++;
      const record = jobs[index]!;
      const thumbnailPath = path.resolve(record.thumbnail_path!);
      try {
        let result: ProcessThumbnailResult;
        if (record.file_path && existsSync(record.file_path)) {
          const video = await processVideoSamples({
            videoPath: path.resolve(record.file_path),
            thumbnailPath,
            force: options.force,
          });
          result = video;
          if (video.lastValidCropPath) {
            validVideos.push(video);
          }
        } else {
          result = await processThumbnail(thumbnailPath, {
            force: options.force,
          });
        }
        results.push(result);
        if (result.status === "processed") {
          processed += 1;
        } else if (result.status === "skipped") {
          skipped += 1;
        } else {
          noPerson += 1;
        }
        options.onResult?.(result);
      } catch (error) {
        failed += 1;
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Detection failed for ${thumbnailPath}: ${message}`);
      }
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, Math.max(jobs.length, 1)) },
      () => worker(),
    ),
  );

  // Videos starting in the same second share a name; number the later ones (2), (3)...
  const sortedVideos = [...validVideos].sort((a, b) =>
    path.basename(a.thumbnailPath).localeCompare(path.basename(b.thumbnailPath)),
  );
  const copiesByName = new Map<string, number>();
  const screenshotPaths: string[] = [];
  for (const video of sortedVideos) {
    const cropPath = video.lastValidCropPath!;
    const dir = path.dirname(cropPath);
    const nameKey = path.join(dir, screenshotNameFor(video.thumbnailPath));
    const copy = (copiesByName.get(nameKey) ?? 0) + 1;
    copiesByName.set(nameKey, copy);
    const screenshotPath = path.join(
      dir,
      screenshotNameFor(video.thumbnailPath, copy),
    );
    await runFfmpeg([
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      cropPath,
      screenshotPath,
    ]);
    screenshotPaths.push(screenshotPath);
  }

  return { processed, skipped, noPerson, failed, results, screenshotPaths };
}
