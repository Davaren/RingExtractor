#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { loginWithEmailPassword } from "./auth.js";
import { backfillEventsIndex } from "./detect.js";
import { runExtract } from "./extract.js";
import { detectEventsUnder } from "./thumb-samples.js";

function parsePositiveInt(value: string, label: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`Invalid ${label}: ${value}`);
  }
  return n;
}

function collectIds(value: unknown): number[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const values = Array.isArray(value) ? value : [value];
  const ids = values.map((item) => {
    const n = Number.parseInt(String(item), 10);
    if (!Number.isFinite(n)) {
      throw new Error(`Invalid camera id: ${item}`);
    }
    return n;
  });
  return ids.length ? ids : undefined;
}

const program = new Command();

program
  .name("ring-extractor")
  .description("Extract Ring video history and recordings to local disk")
  .option("--from <date>", "Only include events at or after this ISO date")
  .option("--to <date>", "Only include events at or before this ISO date")
  .option("--out <dir>", "Output directory for videos and events.json", "./data")
  .option("--no-video", "Fetch metadata only; do not download recordings")
  .option(
    "--concurrency <n>",
    "Max concurrent downloads",
    (value) => parsePositiveInt(value, "--concurrency"),
    2,
  )
  .option("--email <email>", "Ring account email (or set RING_EMAIL)")
  .option("--password <password>", "Ring account password (or set RING_PASSWORD)")
  .option(
    "--login",
    "Force email/password login even if a refresh token already exists",
  )
  .option(
    "--camera <id>",
    "Only include this camera ID (repeatable)",
    (value, previous: string[] = []) => previous.concat(value),
  )
  .option(
    "--exclude-camera <id>",
    "Exclude this camera ID (repeatable)",
    (value, previous: string[] = []) => previous.concat(value),
  )
  .action(async (opts) => {
    try {
      await runExtract(
        {
          from: opts.from,
          to: opts.to,
          out: opts.out,
          noVideo: opts.video === false,
          concurrency: opts.concurrency,
          cameraIds: collectIds(opts.camera),
          excludeCameraIds: collectIds(opts.excludeCamera),
          auth: {
            email: opts.email,
            password: opts.password,
            forceLogin: Boolean(opts.login),
          },
        },
        (event) => {
          if (event.type === "records" || event.type === "progress") {
            return;
          }
          if (event.type === "error") {
            console.error(event.message);
          } else {
            console.log(event.message);
          }
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exitCode = 1;
    }
  });

program
  .command("login")
  .description("Log in with email/password (and 2FA) and save a refresh token")
  .option("--email <email>", "Ring account email (or set RING_EMAIL)")
  .option("--password <password>", "Ring account password (or set RING_PASSWORD)")
  .action(async (opts) => {
    try {
      await loginWithEmailPassword({
        email: opts.email,
        password: opts.password,
      });
      console.log("Login successful. Refresh token saved to .ring-token");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exitCode = 1;
    }
  });

program
  .command("detect")
  .description(
    "Run person/pose detection on existing thumbnails and write subject crops",
  )
  .option("--out <dir>", "Data directory with thumbnails and events.json", "./data")
  .option("--force", "Re-run detection even when .detect.json already exists")
  .option(
    "--concurrency <n>",
    "Max concurrent detections",
    (value) => parsePositiveInt(value, "--concurrency"),
    1,
  )
  .action(async (opts) => {
    try {
      console.log(`Detecting people under ${opts.out}...`);
      const summary = await detectEventsUnder(opts.out, {
        force: Boolean(opts.force),
        concurrency: opts.concurrency,
        onResult: (result) => {
          if (result.status === "processed") {
            const samples =
              "samplePaths" in result && result.samplePaths
                ? ` (${result.samplePaths.length} samples)`
                : "";
            console.log(
              `Cropped ${result.peopleCount} person(s)${samples}: ${result.cropPath}`,
            );
          }
        },
      });
      const updated = await backfillEventsIndex(opts.out, summary.results);
      console.log(
        `Done. processed=${summary.processed} skipped=${summary.skipped} no_person=${summary.noPerson} failed=${summary.failed} index_updated=${updated}`,
      );
      for (const screenshotPath of summary.screenshotPaths) {
        console.log(`Wrote last valid pose frame: ${screenshotPath}`);
      }
      if (summary.failed > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(message);
      process.exitCode = 1;
    }
  });

program.parse();
