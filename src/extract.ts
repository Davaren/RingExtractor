import path from "node:path";
import type { RingApi } from "ring-client-api";
import { createRingApi, type AuthOptions } from "./auth.js";
import { downloadRecordings } from "./download.js";
import { fetchAllCameraEvents } from "./history.js";
import {
  buildIndexRecord,
  writeEventsIndex,
  type EventIndexRecord,
} from "./index-writer.js";
import {
  downloadThumbnailsForEvents,
  type ThumbnailDownloadResult,
} from "./thumbnails.js";
import { processVideoSamples } from "./thumb-samples.js";

export interface ExtractOptions {
  from?: string;
  to?: string;
  out?: string;
  noVideo?: boolean;
  concurrency?: number;
  /** If set, only these camera IDs are included. */
  cameraIds?: number[];
  /** Camera IDs to skip (applied after cameraIds, if both are set). */
  excludeCameraIds?: number[];
  auth?: AuthOptions;
}

export interface DownloadProgress {
  cameraId: number;
  dingId: string;
  received: number;
  total: number | null;
}

export interface ExtractProgressEvent {
  type: "status" | "camera" | "download" | "records" | "progress" | "done" | "error";
  message: string;
  records?: EventIndexRecord[];
  progress?: DownloadProgress;
  indexPath?: string;
}

function parseDate(value: string, label: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label} date: ${value}`);
  }
  return date;
}

export function filterCameras<T extends { id: number; name: string }>(
  cameras: T[],
  options: Pick<ExtractOptions, "cameraIds" | "excludeCameraIds">,
): T[] {
  let selected = cameras;

  if (options.cameraIds?.length) {
    const include = new Set(options.cameraIds);
    selected = selected.filter((camera) => include.has(camera.id));
  }

  if (options.excludeCameraIds?.length) {
    const exclude = new Set(options.excludeCameraIds);
    selected = selected.filter((camera) => !exclude.has(camera.id));
  }

  return selected;
}

export async function runExtract(
  options: ExtractOptions,
  onProgress?: (event: ExtractProgressEvent) => void,
): Promise<{ records: EventIndexRecord[]; indexPath: string }> {
  const emit = (event: ExtractProgressEvent): void => {
    onProgress?.(event);
  };

  const range = {
    from: options.from ? parseDate(options.from, "from") : undefined,
    to: options.to ? parseDate(options.to, "to") : undefined,
  };

  if (range.from && range.to && range.from > range.to) {
    throw new Error("from must be earlier than or equal to to");
  }

  const outDir = path.resolve(options.out ?? "./data");
  emit({ type: "status", message: `Output directory: ${outDir}` });

  const ringApi: RingApi = await createRingApi(options.auth ?? {});
  try {
    const allCameras = await ringApi.getCameras();
    if (allCameras.length === 0) {
      throw new Error("No Ring cameras found on this account");
    }

    const cameras = filterCameras(allCameras, options);
    if (cameras.length === 0) {
      throw new Error(
        "No cameras matched the include/exclude filters. Check camera IDs.",
      );
    }

    emit({
      type: "status",
      message: `Using ${cameras.length} of ${allCameras.length} camera(s): ${cameras
        .map((camera) => camera.name)
        .join(", ")}`,
    });

    emit({ type: "status", message: "Fetching event history..." });
    const history = await fetchAllCameraEvents(cameras, { range });

    const records: EventIndexRecord[] = [];
    const recordIndex = new Map<string, number>();
    const thumbnails = new Map<string, ThumbnailDownloadResult>();
    const keyOf = (cameraId: number, dingId: string): string =>
      `${cameraId}:${dingId}`;
    const emitRecords = (): void => {
      emit({ type: "records", message: "", records });
    };
    let failedCount = 0;

    // Phase 1: metadata for every camera, shown immediately.
    for (const { camera, events } of history) {
      emit({
        type: "camera",
        message: `${camera.name}: ${events.length} event(s) in range`,
      });
      for (const event of events) {
        recordIndex.set(keyOf(camera.id, event.ding_id_str), records.length);
        records.push(
          buildIndexRecord(
            camera.id,
            camera.name,
            event,
            null,
            Boolean(options.noVideo),
          ),
        );
      }
    }
    emitRecords();

    // Phase 2: thumbnails, each shown as soon as it is saved.
    for (const { camera, events } of history) {
      emit({
        type: "status",
        message: `${camera.name}: fetching thumbnails...`,
      });
      const cameraThumbs = await downloadThumbnailsForEvents(
        camera,
        events,
        outDir,
        Math.max(2, options.concurrency ?? 2),
        {
          onAssets: (assets) => {
            for (const event of events) {
              const asset = assets.get(event.ding_id_str);
              if (asset?.duration == null) continue;
              const index = recordIndex.get(keyOf(camera.id, event.ding_id_str))!;
              records[index] = { ...records[index], duration: asset.duration };
            }
            emitRecords();
          },
          onResult: (event, result) => {
            const key = keyOf(camera.id, event.ding_id_str);
            thumbnails.set(key, result);
            records[recordIndex.get(key)!] = buildIndexRecord(
              camera.id,
              camera.name,
              event,
              null,
              Boolean(options.noVideo),
              result,
            );
            emitRecords();
          },
        },
      );
      const thumbDownloaded = [...cameraThumbs.values()].filter(
        (item) => item.status === "downloaded" || item.status === "skipped",
      ).length;
      emit({
        type: "status",
        message: `${camera.name}: ${thumbDownloaded}/${events.length} thumbnail(s) ready`,
      });
    }
    await writeEventsIndex(outDir, records);

    // Phase 3: videos, with per-event byte progress.
    if (!options.noVideo) {
      const items = history.flatMap(({ camera, events }) =>
        events.map((event) => ({ camera, event })),
      );
      emit({
        type: "status",
        message: `Downloading ${items.length} recording(s)...`,
      });
      await downloadRecordings(
        items,
        { outDir, concurrency: options.concurrency ?? 2 },
        {
          onProgress: (index, received, total) => {
            emit({
              type: "progress",
              message: "",
              progress: {
                cameraId: items[index].camera.id,
                dingId: items[index].event.ding_id_str,
                received,
                total,
              },
            });
          },
          onResult: async (index, download) => {
            const { camera, event } = items[index];
            const key = keyOf(camera.id, event.ding_id_str);
            let thumb = thumbnails.get(key);

            if (
              download.filePath &&
              thumb?.filePath &&
              (download.status === "downloaded" || download.status === "skipped")
            ) {
              try {
                const samples = await processVideoSamples({
                  videoPath: download.filePath,
                  thumbnailPath: thumb.filePath,
                });
                thumb = {
                  ...thumb,
                  cropPath: samples.cropPath
                    ? path.resolve(samples.cropPath)
                    : null,
                  peopleCount: samples.peopleCount,
                  samplePaths: samples.samplePaths,
                };
                thumbnails.set(key, thumb);
              } catch (error) {
                const message =
                  error instanceof Error ? error.message : String(error);
                console.error(
                  `Video sample thumbs failed for ${event.ding_id_str}: ${message}`,
                );
              }
            }

            const record = buildIndexRecord(
              camera.id,
              camera.name,
              event,
              download,
              false,
              thumb,
            );
            records[recordIndex.get(key)!] = record;
            emitRecords();

            if (record.status === "failed") {
              failedCount += 1;
              emit({
                type: "download",
                message: `Failed ${record.ding_id_str} (${camera.name}): ${record.error}`,
              });
            } else if (record.status === "downloaded") {
              emit({
                type: "download",
                message: `Downloaded ${record.file_path}`,
              });
            } else if (record.status === "skipped") {
              emit({
                type: "download",
                message: `Skipped existing ${record.file_path}`,
              });
            } else if (record.status === "no_recording") {
              emit({
                type: "download",
                message: `No recording for ${record.ding_id_str} (${camera.name})`,
              });
            }
          },
        },
      );
    }

    const indexPath = await writeEventsIndex(outDir, records);
    emit({
      type: "done",
      message: `Wrote index: ${indexPath} (${records.length} record(s))`,
      records,
      indexPath,
    });

    if (failedCount > 0) {
      throw new Error(`${failedCount} recording download(s) failed`);
    }

    return { records, indexPath };
  } finally {
    ringApi.disconnect();
  }
}
