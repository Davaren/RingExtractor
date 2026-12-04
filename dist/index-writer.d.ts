import type { CameraEvent } from "ring-client-api";
import type { DownloadResult } from "./download.js";
export type EventIndexStatus = "downloaded" | "skipped" | "failed" | "no_recording" | "metadata_only";
export interface EventIndexRecord {
    ding_id_str: string;
    camera_id: number;
    camera_name: string;
    kind: CameraEvent["kind"];
    created_at: string;
    state: CameraEvent["state"];
    recording_status: CameraEvent["recording_status"];
    file_path: string | null;
    status: EventIndexStatus;
    error?: string;
}
export declare function buildIndexRecord(cameraId: number, cameraName: string, event: CameraEvent, download?: DownloadResult | null, metadataOnly?: boolean): EventIndexRecord;
export declare function writeEventsIndex(outDir: string, records: EventIndexRecord[]): Promise<string>;
