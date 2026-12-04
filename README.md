# Ring Video History Extractor

Local archival toolkit for Ring camera footage. It exports event history and recordings from Ring Protect cloud retention onto disk you control, then runs on-device person and pose detection so the archive remains searchable and reviewable long after Ring’s cloud window expires.

Ring Protect typically retains video for a limited period (often around 60 days). This application is intended for **long-term archival**: periodic extracts build a durable, camera-organized library under `./data`, independent of Ring’s retention policy. Complementary **automated person detection** samples each clip, scores subject presence with a local pose model, and produces subject-cropped thumbnails for faster browsing—without uploading footage to a third-party vision service.

## Capabilities

- **Archival extract** — download event metadata and MP4 recordings for selected cameras and date ranges; re-runs skip files that already exist
- **Local index** — `events.json` catalog with paths, durations, statuses, and detection fields for offline query and UI browse
- **Person / pose detection** — YOLOv8n-pose (ONNX) runs entirely on your machine; frames at 1% and 10–90% of each video are scored; the best subject crop is kept for the grid
- **Web UI** — sign in, extract by range, browse the archive with hover-cycled sample thumbs, delete local copies, or permanently delete from Ring cloud and disk

## Requirements

- Node.js 20+
- A Ring account with an active **Ring Protect** plan (cloud video history)

## Setup

```bash
npm install
cp .env.example .env
```

### Authentication

Use any of these:

**Interactive email/password** (prompts for email, password, and 2FA):

```bash
npm run extract -- login
```

**CLI flags:**

```bash
npm run extract -- login --email you@example.com --password 'secret'
# or during extract:
npm run extract -- --email you@example.com --password 'secret' --from 2024-06-01
```

**Environment variables** in `.env`:

```env
RING_EMAIL=you@example.com
RING_PASSWORD=your_password
```

A successful login saves a refresh token to `.ring-token` (git-ignored). Later runs reuse that token automatically. Use `--login` to force a fresh email/password login.

**Use SMS 2FA.** This app expects email/password plus a text-message code. In the Ring app: Account Settings → Two-factor authentication → Text Message. Passkeys and authenticator apps are not used for this login. After one successful sign-in, the saved refresh token is reused.

## Web UI

```bash
npm install
npm install --prefix web
npm run ui
```

Open [http://localhost:5174](http://localhost:5174). Sign in with Ring email/password (and 2FA), pick a date range, then start an extract. Progress and event results show in the browser; archived videos and detection artifacts land in `./data`.

For local UI development with hot reload:

```bash
npm run dev:server   # API on :5174
npm run dev:web      # Vite on :5173 (proxies /api)
```

## CLI usage

```bash
# Last few days of history + videos
npm run extract -- --from 2024-06-01T00:00:00Z --out ./data

# Date range
npm run extract -- --from 2024-06-01 --to 2024-06-07 --out ./data

# Metadata only (no video downloads)
npm run extract -- --from 2024-06-01 --no-video

# Limit concurrent downloads (default: 2)
npm run extract -- --from 2024-06-01 --concurrency 1

# Include/exclude cameras by ID
npm run extract -- --from 2024-06-01 --camera 123456789 --camera 987654321
npm run extract -- --from 2024-06-01 --exclude-camera 123456789
```

### Output layout

```text
data/
  events.json
  Front Door/
    2024-06-01/
      2024-06-01T12-34-56-000Z_<ding_id>.mp4
      thumbs/
        2024-06-01T12-34-56-000Z_<ding_id>.jpg
        2024-06-01T12-34-56-000Z_<ding_id>.crop.jpg
        2024-06-01T12-34-56-000Z_<ding_id>.p01.jpg … .p90.jpg
        2024-06-01T12-34-56-000Z_<ding_id>.detect.json
```

`events.json` includes one record per event with `ding_id_str`, camera info, `kind`, `created_at`, `state`, `recording_status`, local `file_path`, `thumbnail_path`, `thumbnail_crop_path`, `thumbnail_sample_paths`, `people_count`, `duration`, and `status` (`downloaded` | `skipped` | `failed` | `no_recording` | `metadata_only`).

After a recording is archived, frames are sampled at **1% and 10–90%** of the clip (`*.p01.jpg` … `*.p90.jpg`). Each frame runs local person/pose detection and is pose-cropped when a subject is found (`*.p01.crop.jpg` …). The strongest crop becomes the resting `*.crop.jpg`; `thumbnail_sample_paths` lists only those pose crops. Hover a browse/table thumb to cycle the cropped samples. The video poster / detail view still uses the full frame.

### Person detection backfill

For archives extracted before detection was enabled, or to re-score after model updates:

```bash
# Run detection on existing recordings/thumbnails and update events.json
npm run detect -- --out ./data

# Force re-run even when .detect.json already exists
npm run detect -- --out ./data --force
```

ONNX weights download once into `models/` (git-ignored) on first use. Inference stays on-device. The Ultralytics YOLO weights are AGPL-3.0—suitable for local personal archival use; redistribution would require a different model.

Re-runs skip files that already exist. Failed video downloads are recorded in the index and the process exits non-zero. Missing thumbnails do not fail the run. Detection failures are logged and do not fail the extract.

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run ui` | Build web UI and start the local archival browser |
| `npm run extract -- …` | Extract history and recordings to disk |
| `npm run detect -- …` | Backfill person/pose crops on an existing archive |
| `npm run build` | Compile API/CLI and web UI |
| `npm run typecheck` / `npm run lint` | Type-check |
| `npm test` | Unit tests (pagination / date filtering / detect) |

## Notes

- `ring-client-api` is unofficial; Ring may change endpoints without notice.
- Cloud retention is limited by your Ring Protect plan; this tool exists so local copies can outlive that window.
- Alarm-only devices have no video history.
- Keep `./data` on reliable storage and back it up like any other archival media.
