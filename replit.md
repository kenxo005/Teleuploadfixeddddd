# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server + Telegram bot locally

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.

## Telegram URL → Telegram Bot

The `api-server` artifact also runs a Telegram bot that downloads any direct
URL and sends the file back to the user.

- Entry point: `artifacts/api-server/src/bot/index.ts` (started from `src/index.ts`)
- Modules:
  - `bot/handlers.ts` — message routing and the download → upload pipeline
  - `bot/download.ts` — `aria2c -x16` for max throughput, `got` stream fallback
  - `bot/progress.ts` — progress-bar formatter and edit-message throttle
- Required secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`
- Uses `gramjs` (MTProto) so the bot can upload files up to ~2 GB (the regular
  Bot API caps uploads at 50 MB).
- System dep: `aria2` (multi-connection downloader) — installed via Nix.
- Session is persisted to `.telegram-bot-session` (gitignored).
- Files are downloaded into `os.tmpdir()` and removed after upload.

### Streaming pipeline for big files (>1.5 GB)

The Replit container has a hard write quota around 6 GB, well below the 10+ GB
files the user wants to forward. Two streaming modes avoid ever holding the
whole file on disk:

1. **Video sources** → `bot/ffmpegSegment.ts` runs `ffmpeg -i URL -c copy -f
   segment -segment_format mp4 -reset_timestamps 1`. Each output file is a
   self-contained, fully-indexed `.mp4` whose timeline matches its real
   duration (fixes the "1.5 GB part advertises 4 h timeline but only first
   30 min plays" bug). No re-encoding, so it's effectively download-bound.
   Detected via `probeVideoFromUrl()` (ffprobe over HTTP Range).
2. **Non-video sources** → `streamDownloadAndUploadInParts()` slices the URL
   with HTTP Range requests; the user re-joins parts with `cat`.

Both share the same backpressure design: at most 1 segment is buffered ahead
on disk while another is uploading to Telegram. ffmpeg is paused with
`SIGSTOP` / `SIGCONT` to enforce this. Peak disk = ~3 GB regardless of the
source file size.

### Tunables (env vars)

- `UPLOAD_WORKERS` (default 24, max 64) — gramjs file upload workers.
- `UPLOAD_PART_CONCURRENCY` (default 3, max 6) — parallel slice uploads.
- `MTPROTO_PROXY_HOST` / `MTPROTO_PROXY_PORT` / `MTPROTO_PROXY_SECRET` —
  optional MTProto proxy (often the only way to push past Replit→Telegram-DC
  bandwidth ceilings).
