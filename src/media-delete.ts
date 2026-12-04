import { promises as fs } from "node:fs";
import path from "node:path";
import type { RingRestClient } from "ring-client-api/rest-client";
import {
  cropPathFor,
  detectSidecarPathFor,
} from "./detect.js";
import {
  writeEventsIndex,
  type EventIndexRecord,
} from "./index-writer.js";
import { deleteRingDing } from "./ring-delete.js";

export interface EventKey {
  camera_id: number;
  ding_id_str: string;
}

export interface DeleteMediaResult {
  deletedEvents: number;
  deletedFiles: number;
  missingFiles: number;
  ringDeleted: number;
  ringAlreadyGone: number;
  ringFailed: Array<{ ding_id_str: string; error: string }>;
  skippedEvents: number;
  records: EventIndexRecord[];
}

export interface DeleteMediaOptions {
  /** Also permanently delete the event from Ring cloud history. */
  deleteFromRing?: boolean;
  restClient?: RingRestClient;
}

function eventKey(cameraId: number, dingId: string): string {
  return `${cameraId}:${dingId}`;
}

async function safeUnlink(filePath: string | null | undefined): Promise<boolean> {
  if (!filePath) {
    return false;
  }
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function readEventsIndex(dataDir: string): Promise<EventIndexRecord[]> {
  const indexPath = path.join(dataDir, "events.json");
  try {
    const raw = await fs.readFile(indexPath, "utf8");
    const parsed = JSON.parse(raw) as EventIndexRecord[];
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

/**
 * Every file written for one event shares its `<timestamp>_<ding_id>` stem:
 * the video, the thumbnail, crops, detect sidecars, and all sample frames,
 * including labels no longer in use. Sweep the video and thumbs folders for them.
 */
async function eventArtifacts(record: EventIndexRecord): Promise<string[]> {
  const anyPath = record.file_path ?? record.thumbnail_path;
  if (!anyPath) {
    return [];
  }
  const stem = path.parse(anyPath).name;
  const dirs = new Set(
    [record.file_path, record.thumbnail_path]
      .filter((p): p is string => Boolean(p))
      .map((p) => path.dirname(p)),
  );
  const found: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    for (const name of names) {
      if (name.startsWith(`${stem}.`)) {
        found.push(path.join(dir, name));
      }
    }
  }
  return found;
}

async function unlinkEventFiles(
  record: EventIndexRecord,
): Promise<{ deletedFiles: number; missingFiles: number }> {
  let deletedFiles = 0;
  let missingFiles = 0;
  const cropPath =
    record.thumbnail_crop_path ??
    (record.thumbnail_path ? cropPathFor(record.thumbnail_path) : null);
  const sidecarPath = record.thumbnail_path
    ? detectSidecarPathFor(record.thumbnail_path)
    : null;
  const artifacts = await eventArtifacts(record);
  const filePaths = new Set(
    [
      record.file_path,
      record.thumbnail_path,
      cropPath,
      sidecarPath,
      ...(record.thumbnail_sample_paths ?? []),
      ...artifacts,
    ].filter((p): p is string => Boolean(p)),
  );
  for (const filePath of filePaths) {
    const removed = await safeUnlink(filePath);
    if (removed) {
      deletedFiles += 1;
    } else if (
      filePath &&
      (filePath === record.file_path || filePath === record.thumbnail_path)
    ) {
      missingFiles += 1;
    }
  }
  return { deletedFiles, missingFiles };
}

/**
 * Delete selected events from the local archive (and optionally from Ring cloud).
 * When `deleteFromRing` is set, Ring deletion must succeed (or already be gone)
 * before local files/index rows are removed for that event.
 */
export async function deleteSelectedMedia(
  dataDir: string,
  keys: EventKey[],
  options: DeleteMediaOptions = {},
): Promise<DeleteMediaResult> {
  if (!keys.length) {
    throw new Error("No events selected for deletion");
  }

  const deleteFromRing = Boolean(options.deleteFromRing);
  if (deleteFromRing && !options.restClient) {
    throw new Error(
      "Ring cloud delete requires an authenticated Ring session (restClient)",
    );
  }

  const selected = new Set(
    keys.map((key) => eventKey(key.camera_id, key.ding_id_str)),
  );
  const records = await readEventsIndex(dataDir);
  const keep: EventIndexRecord[] = [];
  let deletedEvents = 0;
  let deletedFiles = 0;
  let missingFiles = 0;
  let ringDeleted = 0;
  let ringAlreadyGone = 0;
  let skippedEvents = 0;
  const ringFailed: Array<{ ding_id_str: string; error: string }> = [];

  for (const record of records) {
    const key = eventKey(record.camera_id, record.ding_id_str);
    if (!selected.has(key)) {
      keep.push(record);
      continue;
    }

    if (deleteFromRing && options.restClient) {
      const ringResult = await deleteRingDing(
        options.restClient,
        record.ding_id_str,
      );
      if (ringResult.status === "failed") {
        ringFailed.push({
          ding_id_str: record.ding_id_str,
          error: ringResult.error ?? "Ring delete failed",
        });
        keep.push(record);
        skippedEvents += 1;
        continue;
      }
      if (ringResult.status === "deleted") {
        ringDeleted += 1;
      } else {
        ringAlreadyGone += 1;
      }
    }

    deletedEvents += 1;
    const fileResult = await unlinkEventFiles(record);
    deletedFiles += fileResult.deletedFiles;
    missingFiles += fileResult.missingFiles;
  }

  await writeEventsIndex(dataDir, keep);

  return {
    deletedEvents,
    deletedFiles,
    missingFiles,
    ringDeleted,
    ringAlreadyGone,
    ringFailed,
    skippedEvents,
    records: keep,
  };
}
