import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { deleteSelectedMedia } from "./media-delete.js";
import type { EventIndexRecord } from "./index-writer.js";

describe("deleteSelectedMedia", () => {
  it("deletes selected media files and removes events from the index", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "ring-delete-"));
    const videoPath = path.join(dataDir, "Front", "clip.mp4");
    const thumbPath = path.join(dataDir, "Front", "thumbs", "clip.jpg");
    await mkdir(path.dirname(thumbPath), { recursive: true });
    await writeFile(videoPath, "video");
    await writeFile(thumbPath, "thumb");

    const records: EventIndexRecord[] = [
      {
        ding_id_str: "1",
        camera_id: 10,
        camera_name: "Front",
        kind: "motion",
        created_at: "2024-01-01T00:00:00.000Z",
        state: "completed",
        recording_status: "ready",
        file_path: videoPath,
        thumbnail_path: thumbPath,
        thumbnail_crop_path: null,
        thumbnail_sample_paths: null,
        people_count: null,
        duration: 12,
        status: "downloaded",
      },
      {
        ding_id_str: "2",
        camera_id: 10,
        camera_name: "Front",
        kind: "ding",
        created_at: "2024-01-02T00:00:00.000Z",
        state: "completed",
        recording_status: "ready",
        file_path: null,
        thumbnail_path: null,
        thumbnail_crop_path: null,
        thumbnail_sample_paths: null,
        people_count: null,
        duration: null,
        status: "metadata_only",
      },
    ];
    await writeFile(path.join(dataDir, "events.json"), JSON.stringify(records));

    const result = await deleteSelectedMedia(dataDir, [
      { camera_id: 10, ding_id_str: "1" },
    ]);

    assert.equal(result.deletedEvents, 1);
    assert.equal(result.deletedFiles, 2);
    assert.equal(result.ringDeleted, 0);
    assert.equal(result.skippedEvents, 0);
    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].ding_id_str, "2");

    const saved = JSON.parse(
      await readFile(path.join(dataDir, "events.json"), "utf8"),
    ) as EventIndexRecord[];
    assert.equal(saved.length, 1);
    assert.equal(saved[0].ding_id_str, "2");
  });

  it("removes every artifact sharing the event stem and keeps similarly named events", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "ring-delete-"));
    const videoDir = path.join(dataDir, "Front");
    const thumbDir = path.join(videoDir, "thumbs");
    await mkdir(thumbDir, { recursive: true });
    const eventFiles = [
      path.join(videoDir, "clip.mp4"),
      path.join(videoDir, "clip.mp4.partial"),
      path.join(thumbDir, "clip.jpg"),
      path.join(thumbDir, "clip.crop.jpg"),
      path.join(thumbDir, "clip.detect.json"),
      path.join(thumbDir, "clip.p25.jpg"),
      path.join(thumbDir, "clip.p25.detect.json"),
      path.join(thumbDir, "clip.p90.crop.jpg"),
    ];
    const neighborFiles = [
      path.join(videoDir, "clip2.mp4"),
      path.join(thumbDir, "clip2.jpg"),
    ];
    for (const file of [...eventFiles, ...neighborFiles]) {
      await writeFile(file, "x");
    }
    const record: EventIndexRecord = {
      ding_id_str: "1",
      camera_id: 10,
      camera_name: "Front",
      kind: "motion",
      created_at: "2024-01-01T00:00:00.000Z",
      state: "completed",
      recording_status: "ready",
      file_path: path.join(videoDir, "clip.mp4"),
      thumbnail_path: path.join(thumbDir, "clip.jpg"),
      thumbnail_crop_path: null,
      thumbnail_sample_paths: null,
      people_count: null,
      duration: 12,
      status: "downloaded",
    };
    await writeFile(path.join(dataDir, "events.json"), JSON.stringify([record]));

    const result = await deleteSelectedMedia(dataDir, [
      { camera_id: 10, ding_id_str: "1" },
    ]);

    assert.equal(result.deletedFiles, eventFiles.length);
    for (const file of eventFiles) {
      assert.equal(existsSync(file), false, `${file} should be deleted`);
    }
    for (const file of neighborFiles) {
      assert.equal(existsSync(file), true, `${file} should be kept`);
    }
  });
});
