#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import path from "node:path";
import { createRingApi } from "./auth.js";
import { downloadRecordings } from "./download.js";
import { fetchAllCameraEvents } from "./history.js";
import { buildIndexRecord, writeEventsIndex } from "./index-writer.js";
function parseDate(value, label) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw new Error(`Invalid ${label} date: ${value}`);
    }
    return date;
}
function parsePositiveInt(value, label) {
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n < 1) {
        throw new Error(`Invalid ${label}: ${value}`);
    }
    return n;
}
async function runExtract(options) {
    const range = {
        from: options.from ? parseDate(options.from, "--from") : undefined,
        to: options.to ? parseDate(options.to, "--to") : undefined,
    };
    if (range.from && range.to && range.from > range.to) {
        throw new Error("--from must be earlier than or equal to --to");
    }
    const outDir = path.resolve(options.out);
    console.log(`Output directory: ${outDir}`);
    const ringApi = await createRingApi();
    try {
        const cameras = await ringApi.getCameras();
        if (cameras.length === 0) {
            throw new Error("No Ring cameras found on this account");
        }
        console.log(`Found ${cameras.length} camera(s)`);
        for (const camera of cameras) {
            console.log(`  - ${camera.name} (id=${camera.id})`);
        }
        console.log("Fetching event history...");
        const history = await fetchAllCameraEvents(cameras, { range });
        const records = [];
        let failedCount = 0;
        for (const { camera, events } of history) {
            console.log(`${camera.name}: ${events.length} event(s) in range`);
            if (options.noVideo) {
                for (const event of events) {
                    records.push(buildIndexRecord(camera.id, camera.name, event, null, true));
                }
                continue;
            }
            const items = events.map((event) => ({ camera, event }));
            const downloads = await downloadRecordings(items, {
                outDir,
                concurrency: options.concurrency,
            });
            for (let i = 0; i < events.length; i++) {
                const download = downloads[i];
                const record = buildIndexRecord(camera.id, camera.name, events[i], download);
                records.push(record);
                if (record.status === "failed") {
                    failedCount += 1;
                    console.error(`Failed event ${record.ding_id_str} (${camera.name}): ${record.error}`);
                }
                else if (record.status === "downloaded") {
                    console.log(`Downloaded ${record.file_path}`);
                }
                else if (record.status === "skipped") {
                    console.log(`Skipped existing ${record.file_path}`);
                }
                else if (record.status === "no_recording") {
                    console.warn(`No recording for ${record.ding_id_str} (${camera.name}): ${record.error}`);
                }
            }
        }
        const indexPath = await writeEventsIndex(outDir, records);
        console.log(`Wrote index: ${indexPath} (${records.length} record(s))`);
        if (failedCount > 0) {
            throw new Error(`${failedCount} recording download(s) failed`);
        }
    }
    finally {
        ringApi.disconnect();
    }
}
const program = new Command();
program
    .name("ring-extractor")
    .description("Extract Ring video history and recordings to local disk")
    .option("--from <date>", "Only include events at or after this ISO date")
    .option("--to <date>", "Only include events at or before this ISO date")
    .option("--out <dir>", "Output directory for videos and events.json", "./data")
    .option("--no-video", "Fetch metadata only; do not download recordings")
    .option("--concurrency <n>", "Max concurrent downloads", (value) => parsePositiveInt(value, "--concurrency"), 2)
    .action(async (opts) => {
    try {
        await runExtract({
            from: opts.from,
            to: opts.to,
            out: opts.out,
            noVideo: opts.video === false,
            concurrency: opts.concurrency,
        });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        process.exitCode = 1;
    }
});
program.parse();
//# sourceMappingURL=index.js.map