import { promises as fs } from "node:fs";
import path from "node:path";
export function buildIndexRecord(cameraId, cameraName, event, download, metadataOnly = false) {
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
            status: "metadata_only",
        };
    }
    if (!download) {
        throw new Error(`Missing download result for event ${event.ding_id_str} on camera ${cameraId}`);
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
        status: download.status,
        ...(download.error ? { error: download.error } : {}),
    };
}
export async function writeEventsIndex(outDir, records) {
    await fs.mkdir(outDir, { recursive: true });
    const indexPath = path.join(outDir, "events.json");
    await fs.writeFile(indexPath, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    return indexPath;
}
//# sourceMappingURL=index-writer.js.map