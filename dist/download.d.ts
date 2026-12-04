import type { CameraEvent, RingCamera } from "ring-client-api";
export interface DownloadOptions {
    outDir: string;
    concurrency?: number;
    maxRetries?: number;
    delayMs?: number;
    skipExisting?: boolean;
}
export interface DownloadResult {
    dingId: string;
    cameraId: number;
    cameraName: string;
    filePath: string | null;
    status: "downloaded" | "skipped" | "failed" | "no_recording";
    error?: string;
}
export declare function buildRecordingPath(outDir: string, cameraName: string, event: CameraEvent): string;
export declare function downloadRecording(camera: RingCamera, event: CameraEvent, options: DownloadOptions): Promise<DownloadResult>;
export declare function downloadRecordings(items: Array<{
    camera: RingCamera;
    event: CameraEvent;
}>, options: DownloadOptions): Promise<DownloadResult[]>;
