import { promises as fs } from "node:fs";
import path from "node:path";
import type { CameraEvent } from "ring-client-api";
import type { DownloadResult } from "./download.js";
import type { ThumbnailDownloadResult } from "./thumbnails.js";

export type EventIndexStatus =
  | "downloaded"
  | "skipped"
  | "failed"
  | "no_recording"
  | "metadata_only"
  | "pending";

export interface EventIndexRecord {
  ding_id_str: string;
  camera_id: number;
  camera_name: string;
  kind: CameraEvent["kind"];
  created_at: string;
  state: CameraEvent["state"];
  recording_status: CameraEvent["recording_status"];
  file_path: string | null;
  thumbnail_path: string | null;
  thumbnail_crop_path: string | null;
  thumbnail_sample_paths: string[] | null;
  people_count: number | null;
  duration: number | null;
  status: EventIndexStatus;
  error?: string;
}

export function buildIndexRecord(
  cameraId: number,
  cameraName: string,
  event: CameraEvent,
  download?: DownloadResult | null,
  metadataOnly = false,
  thumbnail?: ThumbnailDownloadResult | null,
): EventIndexRecord {
  const thumbnailPath = thumbnail?.filePath ?? null;
  const thumbnailCropPath = thumbnail?.cropPath ?? null;
  const thumbnailSamplePaths =
    thumbnail?.samplePaths && thumbnail.samplePaths.length > 0
      ? thumbnail.samplePaths
      : null;
  const peopleCount =
    typeof thumbnail?.peopleCount === "number" ? thumbnail.peopleCount : null;
  const duration = thumbnail?.duration ?? null;

  if (metadataOnly) {
    return {
      ding_id_str: event.ding_id_str,
      camera_id: cameraId,
      camera_name: cameraName,
      kind: event.kind,
      created_at: event.created_at,
      state: event.state,
      recording_status: event.recording_status,
      file_path: null,
      thumbnail_path: thumbnailPath,
      thumbnail_crop_path: thumbnailCropPath,
      thumbnail_sample_paths: thumbnailSamplePaths,
      people_count: peopleCount,
      duration,
      status: "metadata_only",
    };
  }

  if (!download) {
    return {
      ding_id_str: event.ding_id_str,
      camera_id: cameraId,
      camera_name: cameraName,
      kind: event.kind,
      created_at: event.created_at,
      state: event.state,
      recording_status: event.recording_status,
      file_path: null,
      thumbnail_path: thumbnailPath,
      thumbnail_crop_path: thumbnailCropPath,
      thumbnail_sample_paths: thumbnailSamplePaths,
      people_count: peopleCount,
      duration,
      status: "pending",
    };
  }

  return {
    ding_id_str: event.ding_id_str,
    camera_id: cameraId,
    camera_name: cameraName,
    kind: event.kind,
    created_at: event.created_at,
    state: event.state,
    recording_status: event.recording_status,
    file_path: download.filePath,
    thumbnail_path: thumbnailPath,
    thumbnail_crop_path: thumbnailCropPath,
    thumbnail_sample_paths: thumbnailSamplePaths,
    people_count: peopleCount,
    duration,
    status: download.status,
    ...(download.error ? { error: download.error } : {}),
  };
}

export async function writeEventsIndex(
  outDir: string,
  records: EventIndexRecord[],
): Promise<string> {
  await fs.mkdir(outDir, { recursive: true });
  const indexPath = path.join(outDir, "events.json");
  await fs.writeFile(indexPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
  return indexPath;
}
