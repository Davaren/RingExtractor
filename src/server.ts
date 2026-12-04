import "dotenv/config";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearRefreshToken,
  complete2faLogin,
  createRingApiFromStoredToken,
  loadRefreshToken,
  loginProgrammatic,
} from "./auth.js";
import { backfillEventsIndex } from "./detect.js";
import { runExtract } from "./extract.js";
import type { EventIndexRecord } from "./index-writer.js";
import { deleteSelectedMedia } from "./media-delete.js";
import { detectEventsUnder } from "./thumb-samples.js";
import { repairThumbnailsUnder } from "./thumbnails.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DATA_DIR = path.join(ROOT, "data");
const WEB_DIST = path.join(ROOT, "web", "dist");
const PORT = Number(process.env.PORT || 5174);

function isIgnorableRingPushError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as { code?: string; message?: string };
  return (
    err.code === "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY" ||
    Boolean(err.message?.includes("Public key is not valid for specified curve"))
  );
}

// ring-client-api push notifications can throw uncaught ECDH errors that would
// otherwise take down the UI server. Keep serving HTTP when that happens.
process.on("uncaughtException", (error) => {
  if (isIgnorableRingPushError(error)) {
    console.warn(`Ignoring Ring push decrypt error: ${error.message}`);
    return;
  }
  console.error("Uncaught exception:", error);
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  if (isIgnorableRingPushError(reason)) {
    const message =
      reason instanceof Error ? reason.message : String(reason);
    console.warn(`Ignoring Ring push decrypt rejection: ${message}`);
    return;
  }
  console.error("Unhandled rejection:", reason);
});

type JobStatus = "running" | "completed" | "failed";

interface ExtractJob {
  id: string;
  status: JobStatus;
  logs: string[];
  records: EventIndexRecord[];
  /** Video download progress keyed by `${camera_id}:${ding_id_str}`. */
  progress: Record<string, { received: number; total: number | null }>;
  indexPath?: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

const jobs = new Map<string, ExtractJob>();

function json(
  res: import("node:http").ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody<T>(
  req: import("node:http").IncomingMessage,
): Promise<T> {
  const raw = await readBody(req);
  if (!raw.trim()) {
    return {} as T;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function contentTypeFor(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".json":
      return "application/json; charset=utf-8";
    case ".mp4":
      return "video/mp4";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".png":
      return "image/png";
    case ".ico":
      return "image/x-icon";
    default:
      return "application/octet-stream";
  }
}

async function serveStatic(
  res: import("node:http").ServerResponse,
  filePath: string,
): Promise<boolean> {
  try {
    const data = await fs.readFile(filePath);
    res.writeHead(200, { "Content-Type": contentTypeFor(filePath) });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

async function handleApi(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  url: URL,
): Promise<void> {
  const { pathname } = url;
  const method = req.method ?? "GET";

  if (method === "GET" && pathname === "/api/health") {
    json(res, 200, { ok: true });
    return;
  }

  if (method === "GET" && pathname === "/api/auth/status") {
    const token = await loadRefreshToken(ROOT);
    json(res, 200, { authenticated: Boolean(token) });
    return;
  }

  if (method === "POST" && pathname === "/api/auth/login") {
    const body = await readJsonBody<{ email?: string; password?: string }>(req);
    if (!body.email?.trim() || !body.password?.trim()) {
      json(res, 400, { error: "Email and password are required" });
      return;
    }

    const result = await loginProgrammatic(
      { email: body.email.trim(), password: body.password },
      ROOT,
    );

    if (result.status === "needs_2fa") {
      json(res, 200, {
        status: "needs_2fa",
        sessionId: result.sessionId,
        prompt: result.prompt,
        method: result.method,
        phone: result.phone,
      });
      return;
    }

    json(res, 200, { status: "authenticated" });
    return;
  }

  if (method === "POST" && pathname === "/api/auth/2fa") {
    const body = await readJsonBody<{ sessionId?: string; code?: string }>(req);
    if (!body.sessionId || !body.code) {
      json(res, 400, { error: "sessionId and code are required" });
      return;
    }
    await complete2faLogin(body.sessionId, body.code, ROOT);
    json(res, 200, { status: "authenticated" });
    return;
  }

  if (method === "POST" && pathname === "/api/auth/logout") {
    await clearRefreshToken(ROOT);
    json(res, 200, { status: "logged_out" });
    return;
  }

  if (method === "GET" && pathname === "/api/cameras") {
    const ringApi = await createRingApiFromStoredToken(ROOT);
    try {
      const cameras = await ringApi.getCameras();
      json(
        res,
        200,
        cameras.map((camera) => ({
          id: camera.id,
          name: camera.name,
          kind: camera.deviceType,
        })),
      );
    } finally {
      ringApi.disconnect();
    }
    return;
  }

  if (method === "GET" && pathname === "/api/events") {
    const indexPath = path.join(DATA_DIR, "events.json");
    try {
      const raw = await fs.readFile(indexPath, "utf8");
      json(res, 200, JSON.parse(raw));
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        json(res, 200, []);
        return;
      }
      throw error;
    }
    return;
  }

  if (method === "POST" && pathname === "/api/events/delete") {
    const body = await readJsonBody<{
      events?: Array<{ camera_id: number; ding_id_str: string }>;
      deleteFromRing?: boolean;
    }>(req);

    if (!body.events?.length) {
      json(res, 400, { error: "events array is required" });
      return;
    }

    const deleteFromRing = Boolean(body.deleteFromRing);
    let ringApi: Awaited<
      ReturnType<typeof createRingApiFromStoredToken>
    > | null = null;
    try {
      if (deleteFromRing) {
        ringApi = await createRingApiFromStoredToken(ROOT);
      }
      const result = await deleteSelectedMedia(DATA_DIR, body.events, {
        deleteFromRing,
        restClient: ringApi?.restClient,
      });
      json(res, 200, {
        deletedEvents: result.deletedEvents,
        deletedFiles: result.deletedFiles,
        missingFiles: result.missingFiles,
        ringDeleted: result.ringDeleted,
        ringAlreadyGone: result.ringAlreadyGone,
        ringFailed: result.ringFailed,
        skippedEvents: result.skippedEvents,
        events: result.records,
      });
    } finally {
      ringApi?.disconnect();
    }
    return;
  }

  if (method === "GET" && pathname.startsWith("/api/media/")) {
    const relative = decodeURIComponent(pathname.slice("/api/media/".length));
    const filePath = path.resolve(DATA_DIR, relative);
    if (!filePath.startsWith(DATA_DIR + path.sep) && filePath !== DATA_DIR) {
      json(res, 400, { error: "Invalid media path" });
      return;
    }
    const served = await serveStatic(res, filePath);
    if (!served) {
      json(res, 404, { error: "Media not found" });
    }
    return;
  }

  if (method === "POST" && pathname === "/api/extract") {
    const token = await loadRefreshToken(ROOT);
    if (!token) {
      json(res, 401, { error: "Not authenticated" });
      return;
    }

    const body = await readJsonBody<{
      from?: string;
      to?: string;
      noVideo?: boolean;
      concurrency?: number;
      cameraIds?: number[];
      excludeCameraIds?: number[];
    }>(req);

    const id = randomUUID();
    const job: ExtractJob = {
      id,
      status: "running",
      logs: [],
      records: [],
      progress: {},
      startedAt: new Date().toISOString(),
    };
    jobs.set(id, job);
    json(res, 202, { jobId: id });

    void (async () => {
      try {
        const result = await runExtract(
          {
            from: body.from,
            to: body.to,
            out: DATA_DIR,
            noVideo: Boolean(body.noVideo),
            concurrency: body.concurrency ?? 2,
            cameraIds: body.cameraIds,
            excludeCameraIds: body.excludeCameraIds,
          },
          (event) => {
            if (event.progress) {
              job.progress[`${event.progress.cameraId}:${event.progress.dingId}`] = {
                received: event.progress.received,
                total: event.progress.total,
              };
            }
            if (event.type !== "records" && event.type !== "progress") {
              job.logs.push(event.message);
            }
            if (event.records) {
              job.records = event.records;
            }
            if (event.indexPath) {
              job.indexPath = event.indexPath;
            }
          },
        );
        job.records = result.records;
        job.indexPath = result.indexPath;
        job.status = "completed";
        job.finishedAt = new Date().toISOString();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        job.status = "failed";
        job.error = message;
        job.logs.push(message);
        job.finishedAt = new Date().toISOString();
      }
    })();
    return;
  }

  if (method === "GET" && pathname.startsWith("/api/extract/")) {
    const jobId = pathname.slice("/api/extract/".length);
    const job = jobs.get(jobId);
    if (!job) {
      json(res, 404, { error: "Job not found" });
      return;
    }
    json(res, 200, job);
    return;
  }

  json(res, 404, { error: "Not found" });
}

const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host ?? `localhost:${PORT}`;
    const url = new URL(req.url ?? "/", `http://${host}`);

    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }

    const requestPath =
      url.pathname === "/" ? "/index.html" : url.pathname;
    const candidate = path.join(WEB_DIST, requestPath);
    if (candidate.startsWith(WEB_DIST) && (await serveStatic(res, candidate))) {
      return;
    }

    // SPA fallback
    if (await serveStatic(res, path.join(WEB_DIST, "index.html"))) {
      return;
    }

    json(res, 404, {
      error:
        "Web UI not built. Run `npm run build:web` then restart the server.",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    if (!res.headersSent) {
      json(res, 500, { error: message });
    }
  }
});

server.listen(PORT, () => {
  console.log(`Ring Extractor UI: http://localhost:${PORT}`);
  void repairThumbnailsUnder(DATA_DIR)
    .then((converted) => {
      if (converted > 0) {
        console.log(`Converted ${converted} Ring H.264 thumbnail(s) to JPEG`);
      }
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Thumbnail repair failed: ${message}`);
    })
    .then(async () => {
      // Optional: native ONNX detection can abort the process on bad frames.
      // Keep it off by default so the UI server stays up.
      if (process.env.RING_DETECT_ON_START !== "1") {
        return;
      }
      try {
        const summary = await detectEventsUnder(DATA_DIR, { concurrency: 1 });
        const updated = await backfillEventsIndex(DATA_DIR, summary.results);
        if (
          summary.processed > 0 ||
          summary.noPerson > 0 ||
          summary.failed > 0 ||
          updated > 0
        ) {
          console.log(
            `Person detect: processed=${summary.processed} skipped=${summary.skipped} no_person=${summary.noPerson} failed=${summary.failed} index_updated=${updated}`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`Person detection failed: ${message}`);
      }
    });
});
