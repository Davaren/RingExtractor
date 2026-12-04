import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createWriteStream, existsSync, promises as fs } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import ort from "onnxruntime-node";

const require = createRequire(import.meta.url);

const MODEL_INPUT = 640;
const SCORE_THRESHOLD = 0.4;
const NMS_IOU = 0.5;
const KEYPOINT_COUNT = 17;
/** Tight subject pad — keep just enough margin to avoid clipping heads/limbs. */
const CROP_PAD = 0.05;
/** Floor only; do not force a large crop that pulls in background. */
const MIN_CROP_FRAC = 0.04;
/** Preferred subject crop: portrait 3:4 (width/height). */
const PORTRAIT_ASPECT = 3 / 4;

const DEFAULT_MODEL_URL =
  "https://huggingface.co/Xenova/yolov8n-pose/resolve/main/onnx/model.onnx";
const MODEL_FILENAME = "yolov8n-pose.onnx";

export interface Keypoint {
  x: number;
  y: number;
  confidence: number;
}

export interface PersonDetection {
  /** Axis-aligned box in source image pixels: [x1, y1, x2, y2]. */
  box: [number, number, number, number];
  score: number;
  keypoints: Keypoint[];
}

export interface CropBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectSidecar {
  version: 1;
  model: string;
  width: number;
  height: number;
  people: PersonDetection[];
}

export interface ProcessThumbnailResult {
  thumbnailPath: string;
  cropPath: string | null;
  peopleCount: number;
  samplePaths?: string[];
  status: "processed" | "skipped" | "no_person";
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

export function modelsDir(): string {
  return process.env.RING_MODELS_DIR
    ? path.resolve(process.env.RING_MODELS_DIR)
    : path.join(packageRoot(), "models");
}

export function modelPath(): string {
  return path.join(modelsDir(), MODEL_FILENAME);
}

export function cropPathFor(thumbnailPath: string): string {
  return thumbnailPath.replace(/\.jpe?g$/i, ".crop.jpg");
}

export function detectSidecarPathFor(thumbnailPath: string): string {
  return thumbnailPath.replace(/\.jpe?g$/i, ".detect.json");
}

export function isCropThumbnail(filePath: string): boolean {
  return /\.crop\.jpe?g$/i.test(filePath);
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

  return "ffmpeg";
}

export async function readJpegSize(
  filePath: string,
): Promise<{ width: number; height: number }> {
  const buf = await fs.readFile(filePath);
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error(`Not a JPEG: ${filePath}`);
  }
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) {
      throw new Error(`Invalid JPEG marker at ${offset}: ${filePath}`);
    }
    const marker = buf[offset + 1];
    if (marker === 0xd9 || marker === 0xda) {
      break;
    }
    const length = buf.readUInt16BE(offset + 2);
    if (length < 2) {
      throw new Error(`Invalid JPEG segment length: ${filePath}`);
    }
    // SOF0..SOF3
    if (marker >= 0xc0 && marker <= 0xc3) {
      return {
        height: buf.readUInt16BE(offset + 5),
        width: buf.readUInt16BE(offset + 7),
      };
    }
    offset += 2 + length;
  }
  throw new Error(`JPEG size not found: ${filePath}`);
}

async function downloadModel(destPath: string, url: string): Promise<void> {
  await fs.mkdir(path.dirname(destPath), { recursive: true });
  const tempPath = `${destPath}.partial`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Failed to download pose model: HTTP ${response.status} ${response.statusText}`,
    );
  }
  if (!response.body) {
    throw new Error("Failed to download pose model: empty response body");
  }
  try {
    const { Readable } = await import("node:stream");
    const nodeStream = Readable.fromWeb(
      response.body as import("node:stream/web").ReadableStream,
    );
    await pipeline(nodeStream, createWriteStream(tempPath));
    await fs.rename(tempPath, destPath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export async function ensureModel(
  options: { url?: string; destPath?: string } = {},
): Promise<string> {
  const dest = options.destPath ?? modelPath();
  if (existsSync(dest)) {
    const stat = await fs.stat(dest);
    if (stat.isFile() && stat.size > 1_000_000) {
      return dest;
    }
  }
  const url = options.url ?? process.env.RING_POSE_MODEL_URL ?? DEFAULT_MODEL_URL;
  console.log(`Downloading pose model to ${dest}...`);
  await downloadModel(dest, url);
  return dest;
}

let sessionPromise: Promise<ort.InferenceSession> | null = null;
let runLock: Promise<void> = Promise.resolve();

async function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const pathToModel = await ensureModel();
      return ort.InferenceSession.create(pathToModel);
    })();
  }
  return sessionPromise;
}

/** Serialize ONNX runs on the shared session. */
async function withSessionLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const next = new Promise<void>((resolve) => {
    release = resolve;
  });
  const prev = runLock;
  runLock = prev.then(() => next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export interface LetterboxInfo {
  scale: number;
  padX: number;
  padY: number;
  width: number;
  height: number;
}

/**
 * Decode JPEG to a 640x640 letterboxed RGB float32 NCHW tensor (0..1),
 * padded with YOLO gray (114/255).
 */
export async function letterboxToTensor(
  jpegPath: string,
  size = MODEL_INPUT,
): Promise<{ tensor: ort.Tensor; info: LetterboxInfo }> {
  const { width, height } = await readJpegSize(jpegPath);
  const scale = Math.min(size / width, size / height);
  const newW = Math.round(width * scale);
  const newH = Math.round(height * scale);
  const padX = Math.floor((size - newW) / 2);
  const padY = Math.floor((size - newH) / 2);

  const ffmpeg = getFfmpegPath();
  const vf = [
    `scale=${newW}:${newH}`,
    `pad=${size}:${size}:${padX}:${padY}:color=0x727272`,
  ].join(",");

  const raw = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        jpegPath,
        "-vf",
        vf,
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(chunks));
        return;
      }
      reject(new Error(`ffmpeg letterbox failed (${code}): ${stderr.slice(-500)}`));
    });
  });

  const expected = size * size * 3;
  if (raw.length !== expected) {
    throw new Error(
      `Unexpected letterbox size: got ${raw.length}, expected ${expected}`,
    );
  }

  const floats = new Float32Array(3 * size * size);
  const plane = size * size;
  for (let i = 0; i < plane; i++) {
    const o = i * 3;
    floats[i] = raw[o]! / 255;
    floats[plane + i] = raw[o + 1]! / 255;
    floats[2 * plane + i] = raw[o + 2]! / 255;
  }

  return {
    tensor: new ort.Tensor("float32", floats, [1, 3, size, size]),
    info: { scale, padX, padY, width, height },
  };
}

function iou(
  a: [number, number, number, number],
  b: [number, number, number, number],
): number {
  const x1 = Math.max(a[0], b[0]);
  const y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]);
  const y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) {
    return 0;
  }
  const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
  const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

export function nonMaxSuppression(
  detections: PersonDetection[],
  iouThreshold = NMS_IOU,
): PersonDetection[] {
  const sorted = [...detections].sort((a, b) => b.score - a.score);
  const kept: PersonDetection[] = [];
  for (const det of sorted) {
    if (kept.every((k) => iou(k.box, det.box) < iouThreshold)) {
      kept.push(det);
    }
  }
  return kept;
}

/**
 * Decode YOLOv8-pose output tensor [1, 56, N] into person detections in source
 * image coordinates.
 */
export function decodeYoloPoseOutput(
  data: Float32Array | number[],
  dims: readonly number[],
  info: LetterboxInfo,
  scoreThreshold = SCORE_THRESHOLD,
): PersonDetection[] {
  if (dims.length !== 3 || dims[0] !== 1) {
    throw new Error(`Unexpected YOLO output dims: ${dims.join("x")}`);
  }
  const channels = dims[1]!;
  const anchors = dims[2]!;
  if (channels < 5 + KEYPOINT_COUNT * 3) {
    throw new Error(`Unexpected YOLO channel count: ${channels}`);
  }

  const detections: PersonDetection[] = [];
  for (let a = 0; a < anchors; a++) {
    const score = data[4 * anchors + a]!;
    if (score < scoreThreshold) {
      continue;
    }
    const cx = data[0 * anchors + a]!;
    const cy = data[1 * anchors + a]!;
    const bw = data[2 * anchors + a]!;
    const bh = data[3 * anchors + a]!;

    const mapX = (x: number) => (x - info.padX) / info.scale;
    const mapY = (y: number) => (y - info.padY) / info.scale;

    const x1 = Math.max(0, Math.min(info.width, mapX(cx - bw / 2)));
    const y1 = Math.max(0, Math.min(info.height, mapY(cy - bh / 2)));
    const x2 = Math.max(0, Math.min(info.width, mapX(cx + bw / 2)));
    const y2 = Math.max(0, Math.min(info.height, mapY(cy + bh / 2)));

    const keypoints: Keypoint[] = [];
    for (let k = 0; k < KEYPOINT_COUNT; k++) {
      const base = 5 + k * 3;
      keypoints.push({
        x: mapX(data[base * anchors + a]!),
        y: mapY(data[(base + 1) * anchors + a]!),
        confidence: data[(base + 2) * anchors + a]!,
      });
    }

    detections.push({
      box: [x1, y1, x2, y2],
      score,
      keypoints,
    });
  }

  return nonMaxSuppression(detections);
}

/** Higher = better thumbnail subject (confidence × area + pose). */
export function scorePeople(people: PersonDetection[]): number {
  let score = 0;
  for (const person of people) {
    const area =
      Math.max(0, person.box[2] - person.box[0]) *
      Math.max(0, person.box[3] - person.box[1]);
    score += person.score * area;
    for (const kp of person.keypoints) {
      if (kp.confidence > 0.3) {
        score += kp.confidence * 100;
      }
    }
  }
  return score;
}

export function computeCropBox(
  detections: PersonDetection[],
  imageWidth: number,
  imageHeight: number,
  options: {
    pad?: number;
    /**
     * Target width/height. Defaults to portrait 3:4. Pass `null` to keep the
     * tight subject box with no aspect padding.
     */
    aspect?: number | null;
    minFrac?: number;
    keypointMinConf?: number;
  } = {},
): CropBox | null {
  if (detections.length === 0) {
    return null;
  }

  const pad = options.pad ?? CROP_PAD;
  const aspect =
    options.aspect === null
      ? null
      : typeof options.aspect === "number"
        ? options.aspect
        : PORTRAIT_ASPECT;
  const minFrac = options.minFrac ?? MIN_CROP_FRAC;
  const keypointMinConf = options.keypointMinConf ?? 0.3;

  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;

  for (const det of detections) {
    x1 = Math.min(x1, det.box[0]);
    y1 = Math.min(y1, det.box[1]);
    x2 = Math.max(x2, det.box[2]);
    y2 = Math.max(y2, det.box[3]);
    for (const kp of det.keypoints) {
      if (kp.confidence < keypointMinConf) {
        continue;
      }
      x1 = Math.min(x1, kp.x);
      y1 = Math.min(y1, kp.y);
      x2 = Math.max(x2, kp.x);
      y2 = Math.max(y2, kp.y);
    }
  }

  if (!Number.isFinite(x1) || x2 <= x1 || y2 <= y1) {
    return null;
  }

  const bw = x2 - x1;
  const bh = y2 - y1;
  x1 -= bw * pad;
  y1 -= bh * pad;
  x2 += bw * pad;
  y2 += bh * pad;

  const subjectW = x2 - x1;
  const subjectH = y2 - y1;
  let width = subjectW;
  let height = subjectH;
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;

  // Pad out to portrait (or requested aspect) when the frame has room.
  if (typeof aspect === "number" && aspect > 0) {
    if (width / height > aspect) {
      height = width / aspect;
    } else {
      width = height * aspect;
    }
  }

  // Tiny floor only — avoid expanding into background for distant subjects.
  const minW = imageWidth * minFrac;
  const minH = imageHeight * minFrac;
  if (width < minW || height < minH) {
    const scale = Math.max(minW / width, minH / height);
    width *= scale;
    height *= scale;
  }

  width = Math.min(width, imageWidth);
  height = Math.min(height, imageHeight);

  if (typeof aspect === "number" && aspect > 0) {
    // Re-fit portrait inside the available image bounds when possible.
    if (width / height > aspect) {
      const idealH = width / aspect;
      if (idealH <= imageHeight) {
        height = idealH;
      } else {
        width = height * aspect;
      }
    } else {
      const idealW = height * aspect;
      if (idealW <= imageWidth) {
        width = idealW;
      } else {
        height = width / aspect;
      }
    }
    width = Math.min(width, imageWidth);
    height = Math.min(height, imageHeight);
    // Never crop tighter than the padded subject box.
    width = Math.max(width, Math.min(subjectW, imageWidth));
    height = Math.max(height, Math.min(subjectH, imageHeight));
  }

  let x = cx - width / 2;
  let y = cy - height / 2;
  x = Math.max(0, Math.min(x, imageWidth - width));
  y = Math.max(0, Math.min(y, imageHeight - height));

  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
  };
}

async function runFfmpegCrop(
  inputPath: string,
  outputPath: string,
  crop: CropBox,
): Promise<void> {
  const ffmpeg = getFfmpegPath();
  const tempPath = `${outputPath}.ffmpeg-partial.jpg`;
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-vf",
        `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`,
        "-q:v",
        "3",
        tempPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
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
      reject(new Error(`ffmpeg crop failed (${code}): ${stderr.slice(-500)}`));
    });
  });
  await fs.rename(tempPath, outputPath);
}

export async function detectPeople(
  jpegPath: string,
): Promise<{ people: PersonDetection[]; width: number; height: number }> {
  const { tensor, info } = await letterboxToTensor(jpegPath);
  const output = await withSessionLock(async () => {
    const session = await getSession();
    const results = await session.run({ images: tensor });
    const out = results[session.outputNames[0]!];
    if (!out) {
      throw new Error("Pose model returned no output");
    }
    return out;
  });

  const people = decodeYoloPoseOutput(
    output.data as Float32Array,
    output.dims,
    info,
  );
  return { people, width: info.width, height: info.height };
}

export async function processThumbnail(
  thumbnailPath: string,
  options: { force?: boolean } = {},
): Promise<ProcessThumbnailResult> {
  const sidecarPath = detectSidecarPathFor(thumbnailPath);
  const cropPath = cropPathFor(thumbnailPath);

  if (!options.force && existsSync(sidecarPath)) {
    let peopleCount = 0;
    try {
      const raw = JSON.parse(await fs.readFile(sidecarPath, "utf8")) as DetectSidecar;
      peopleCount = Array.isArray(raw.people) ? raw.people.length : 0;
    } catch {
      // Sidecar unreadable — reprocess below.
      peopleCount = -1;
    }
    if (peopleCount >= 0) {
      const cropExists = existsSync(cropPath);
      return {
        thumbnailPath,
        cropPath: cropExists ? cropPath : null,
        peopleCount,
        status: "skipped",
      };
    }
  }

  const { people, width, height } = await detectPeople(thumbnailPath);
  const sidecar: DetectSidecar = {
    version: 1,
    model: MODEL_FILENAME,
    width,
    height,
    people,
  };
  await fs.writeFile(sidecarPath, `${JSON.stringify(sidecar, null, 2)}\n`, "utf8");

  if (people.length === 0) {
    await fs.unlink(cropPath).catch(() => undefined);
    return {
      thumbnailPath,
      cropPath: null,
      peopleCount: 0,
      status: "no_person",
    };
  }

  const crop = computeCropBox(people, width, height);
  if (!crop) {
    await fs.unlink(cropPath).catch(() => undefined);
    return {
      thumbnailPath,
      cropPath: null,
      peopleCount: people.length,
      status: "no_person",
    };
  }

  await runFfmpegCrop(thumbnailPath, cropPath, crop);
  return {
    thumbnailPath,
    cropPath,
    peopleCount: people.length,
    status: "processed",
  };
}

export async function detectUnder(
  dataDir: string,
  options: {
    force?: boolean;
    concurrency?: number;
    onResult?: (result: ProcessThumbnailResult) => void;
  } = {},
): Promise<{
  processed: number;
  skipped: number;
  noPerson: number;
  failed: number;
  results: ProcessThumbnailResult[];
}> {
  const thumbs: string[] = [];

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
      if (!entry.isFile()) {
        continue;
      }
      if (!/\.jpe?g$/i.test(entry.name) || isCropThumbnail(entry.name)) {
        continue;
      }
      // Skip multi-sample frames (handled via processVideoSamples).
      if (/\.p\d{2}\.jpe?g$/i.test(entry.name)) {
        continue;
      }
      thumbs.push(fullPath);
    }
  }

  await walk(dataDir);

  const concurrency = Math.max(1, options.concurrency ?? 1);
  const results: ProcessThumbnailResult[] = [];
  let processed = 0;
  let skipped = 0;
  let noPerson = 0;
  let failed = 0;
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < thumbs.length) {
      const index = nextIndex++;
      const filePath = thumbs[index]!;
      try {
        const result = await processThumbnail(filePath, {
          force: options.force,
        });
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
        console.error(`Detection failed for ${filePath}: ${message}`);
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(thumbs.length, 1)) }, () =>
      worker(),
    ),
  );

  return { processed, skipped, noPerson, failed, results };
}

/**
 * Update events.json thumbnail_crop_path / people_count from detect results.
 */
export async function backfillEventsIndex(
  dataDir: string,
  results: ProcessThumbnailResult[],
): Promise<number> {
  const indexPath = path.join(dataDir, "events.json");
  let records: Array<{
    thumbnail_path?: string | null;
    thumbnail_crop_path?: string | null;
    thumbnail_sample_paths?: string[] | null;
    people_count?: number | null;
    [key: string]: unknown;
  }>;
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return 0;
    }
    records = parsed;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  const byThumb = new Map(
    results.map((r) => [path.resolve(r.thumbnailPath), r]),
  );
  let updated = 0;
  for (const record of records) {
    if (!record.thumbnail_path) {
      continue;
    }
    const result = byThumb.get(path.resolve(record.thumbnail_path));
    if (!result) {
      continue;
    }
    // Store absolute paths so mediaUrl can resolve them the same way as thumbnail_path.
    record.thumbnail_crop_path = result.cropPath
      ? path.resolve(result.cropPath)
      : null;
    record.people_count = result.peopleCount;
    record.thumbnail_sample_paths =
      result.samplePaths && result.samplePaths.length > 0
        ? result.samplePaths.map((p) => path.resolve(p))
        : null;
    updated += 1;
  }

  await fs.writeFile(indexPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  return updated;
}
