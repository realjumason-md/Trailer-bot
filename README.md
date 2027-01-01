# Telegram Video Compressor

Source workspace for a Telegram bot that compresses uploaded videos to a chosen resolution and returns the result in the same chat.

## Requirements

- Node.js 24
- pnpm 10.26.1
- Docker for the Railway image build
- A persistent `BOT_DATA_DIR` volume for bot-state and job recovery
- For a local bot run: FFmpeg/ffprobe, yt-dlp, and Telegram's local
  `telegram-bot-api` binary available on `PATH`

## Configure

Copy `.env.example` to `.env` and set the values in a secure local environment. Never commit `.env` or share bot tokens or API hashes.

Required environment variables:

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_API_ID`
- `TELEGRAM_API_HASH`
  To receive a message after each successful bot startup, open a private chat with the bot, tap **Help** and **Chat ID**, then set `TELEGRAM_RESTART_NOTIFICATION_CHAT_ID` to the returned ID in the local environment or Railway. This configured private chat is also the only chat that can use the owner inbox. The bot must have been started in that chat before Telegram allows it to send a message. A notification failure is logged and does not prevent the bot from starting.

When the owner inbox is enabled, the bot records up to 1,000 recent messages from other private chats (text/captions up to 4,096 characters and basic sender/attachment details) so the owner can review and reply. It does not copy media files into the inbox. Users see this notice on the welcome/help screen; avoid sending sensitive information to the bot.

Scene cleaning is optional and disabled by default. Set `ENABLE_SCENE_CLEANING=true` in the local environment or Railway to automatically remove detected freezes longer than 0.6 seconds and solid-black scenes longer than 0.5 seconds. It never removes more than 25% of the source duration or trims the result below 3 seconds; if detection or filtered encoding fails, compression falls back to the original video.

Before first moving a bot from Telegram's hosted Bot API to a local Bot API server, call Telegram's `logOut` method securely. This releases the hosted API session so the local server can receive updates. Do this for the migration, not on each restart. See the [Telegram Bot API documentation](https://core.telegram.org/bots/api#logout).

## Run locally

The default local run mode does not need Telegram credentials or media
binaries. It starts the health-check server without polling Telegram, so you
can work on the API and run the test suite without building Telegram's C++
Bot API server.

```sh
cp .env.example .env
pnpm install
pnpm --filter @workspace/api-server run typecheck
pnpm --filter @workspace/api-server run test
pnpm --filter @workspace/api-server run dev
```

The local `.env` file is loaded by the server start script. Leave
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_API_ID`, and `TELEGRAM_API_HASH` blank for
server-only development; set all three Telegram variables to enable polling.
`PORT=8080` is set in `.env.example`. The API health check is available at
`/api/healthz`; in bot mode it becomes healthy only after local state, the
Telegram Bot API server, and the bot start.

To run the bot without Docker on Debian or Ubuntu:

```sh
sudo apt-get update
sudo apt-get install -y ffmpeg python3 python3-venv
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --upgrade pip "yt-dlp[default]"
```

Install Telegram's official
[`telegram-bot-api`](https://github.com/tdlib/telegram-bot-api) binary and make
sure it is on `PATH`; the Node process starts it automatically. Set the three
Telegram variables in `.env` and run
`pnpm --filter @workspace/api-server run dev`. The local Bot API requires an
API ID and hash from [my.telegram.org](https://my.telegram.org). Before the
first migration from Telegram's hosted Bot API, call `logOut` once as described
above.

## Deploy to Railway

Railway builds the root `Dockerfile`. It compiles Telegram's official local Bot API server and installs FFmpeg, `ffprobe`, and yt-dlp, so the service does not depend on packages preinstalled in the Railway image. Without a volume, the bot stores working files under `/tmp/telegram-video-bot`; set `BOT_DATA_DIR` to `/data/telegram-video-bot` when using the persistent volume below.

1. Create a Railway service from this repository and keep its root directory at the repository root.
2. Add a Railway volume mounted at `/data`. Set `BOT_DATA_DIR` to `/data/telegram-video-bot`. The volume stores the local state file, Telegram's local API state, source videos, and segment checkpoints. Budget at least 20 GB free for a near-5 GB job, with additional headroom for queued/prepared sources and encoding retries.
3. Add these service variables: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `BOT_DATA_DIR=/data/telegram-video-bot`. To enable optional scene cleaning, set `ENABLE_SCENE_CLEANING=true`; it is disabled when unset or false. Set `TELEGRAM_RESTART_NOTIFICATION_CHAT_ID` to your private chat ID from the **Chat ID** button to receive restart messages and enable the owner-only inbox. Railway supplies `PORT`; do not hard-code it in Railway. `NODE_ENV=production` is set by the image.
4. Set the Railway healthcheck path to `/api/healthz` and keep the service to one replica using its persistent volume. A local worker lock prevents a second poller using that same volume. The local state file stores rate-limit windows, Telegram result references, duplicate detection, polling progress, and durable ready/queued/active job metadata. After a restart, the FIFO queue is reconstructed and compression resumes from its last completed segment, retrying an interrupted segment. Uploads or downloads still being prepared when the process stops are not resumable.
5. If this bot is being moved from Telegram's hosted Bot API for the first time, call `logOut` once before starting this service. Do not call it on routine restarts or redeploys.

Long polling is the default. To use a public HTTPS webhook instead, set
`TELEGRAM_WEBHOOK_URL` to the exact URL ending in `/telegram/webhook` and set
`TELEGRAM_WEBHOOK_SECRET` to a 1-256 character secret using letters, numbers,
underscores, or hyphens. The service registers that webhook with Telegram and
validates its secret header; remove both variables to return to long polling.
Do not run separate webhook and polling instances for the same bot token.

In the configured private chat, **Runtime settings** shows the bot's known non-secret runtime values, credential configuration status, and local monitoring metrics for health, uptime, restarts, updates, active-job progress, queue length, job outcomes, and recent errors. It never prints credential values or dumps platform/operating-system environment variables. Use the persistent **Open inbox** button to browse users, view recent message excerpts, and reply with buttons. The **Open inbox** button appears only in the configured owner chat; inbox and runtime-setting actions are also authorization-checked. Inbox history is stored in `BOT_DATA_DIR/telegram-inbox.json` and capped at 1,000 messages. Set `TELEGRAM_RESTART_NOTIFICATION_CHAT_ID` to the ID returned by the **Chat ID** button; owner features are disabled until that ID is valid and only that private chat can use them. Set tokens and API hashes directly in Railway Variables. Only one service should poll a bot token at a time.

Completed videos are hosted by Telegram; the bot stores only reusable `file_id` references and small metadata in `BOT_DATA_DIR/bot-state.json`, never compressed video blobs in its result catalog. Each user can retrieve up to 10 results for seven days with **My results**, `/results`, or `/resend 1`, and can tap a **Resend** button; results are available only in the chat where they were originally sent. Resending the same Telegram upload or video URL in that chat skips a duplicate job and offers the saved result when available. Mount `BOT_DATA_DIR` on persistent storage to keep results, duplicate detection, and rate limits across restarts.

When switching from the previous Redis-backed version, its result references,
rate limits, and queued-job metadata are not automatically migrated. Existing
videos remain accessible in chat history if those messages have not been
deleted; new results are recoverable from the local state file.

The service does not need a public domain to poll Telegram. In webhook mode,
the public domain must route `/telegram/webhook` to this service; otherwise,
the health check is the only required HTTP endpoint.

The Docker image installs `yt-dlp[default]` from PyPI, including the YouTube EJS scripts, and refreshes that extra when the container starts. The `node:24-alpine` runtime provides Node 24, which yt-dlp explicitly enables for JavaScript challenge solving. Update failures are logged but do not stop the bot; it keeps using the version included in the image. Set `YTDLP_AUTO_UPDATE=false` to disable startup updates and use the image's bundled version. This improves YouTube support but cannot make every site work; DRM-protected sources remain unsupported.

For supported sites that require an authenticated session, export a Netscape-format cookie file from a browser session that is authorized to view the video. Transfer it through a secure deployment workflow: set `YTDLP_COOKIES_FILE` to a readable file path, or store the file contents in the deployment's secret-variable manager as `YTDLP_COOKIES_CONTENT`. The entrypoint writes the latter with restricted permissions. Replace the file when the session expires. Never commit cookie files or paste their contents into chat. Cookies only grant the access of the account they came from; they do not unlock private content the account cannot view or DRM-protected media.

## Bot behavior

- Accepts Telegram video uploads up to 4 GB.
- Accepts direct public HTTP/HTTPS download links and supported public video pages up to 5 GB.
- Accepts multiple links in one message and processes them individually in message order, subject to normal queue and submission limits. URL/text-link entities and links in captions are supported; links in captions attached to an uploaded video are not treated as additional downloads.
- Direct public ZIP download links are sent back unchanged as Telegram documents up to 1.9 GB. The bot does not extract them; extract the video and send it back to compress. Direct downloads are checked by ZIP signature, including links without a `.zip` filename.
- Uses yt-dlp for public HLS/DASH manifests and supported video pages, including common extractors for YouTube, TikTok, Instagram, Facebook, X, Reddit, and Vimeo. Coverage changes with site behavior and yt-dlp versions; this is not support for every website.
- Prefers MP4 video/audio formats when available and merges separate streams. Progress includes yt-dlp download progress plus output-size monitoring. Login-required, geo-restricted, rate-limited, unsupported, inaccessible, and DRM-protected sources have distinct user-facing outcomes.
- A configured Netscape cookies file can be used only for content the associated account is allowed to view. Private or login-only content may still be inaccessible, and DRM-protected media remains unsupported.
- Probes the video's real dimensions before showing choices. The resolution menu shows the exact original dimensions, then 144p/240p/320p/360p/480p/640p/720p/960p/1080p/1440p/2160p presets that downscale the source, plus Custom resolution. Upscaling is rejected.
- Encodes with H.264 using the `fast` preset, two FFmpeg threads, and a smaller-first CRF ladder (27, 31, 35, 38), stopping at the first output smaller than the source and below Telegram's 1.9 GB limit (with margin under the Local Bot API server's 2,000 MB upload cap). Set `VIDEO_ENCODING_PRESET` to an x264 preset from `ultrafast` through `veryslow`; set `VIDEO_COMPRESSION_CRF_LEVELS` to 2-8 strictly increasing CRF integers from 18 to 40; `VIDEO_SAME_RESOLUTION_CRF_LEVELS` optionally sets a separate ladder for same-resolution compression. Higher CRF values trade more image quality for smaller files. Same-resolution mode copies the source audio unless scene cleaning is enabled, when audio is re-encoded to keep cuts synchronized; output is sent only if smaller than the original and within the Telegram-safe size limit. If it remains too large, the bot asks for a lower resolution instead of sending it.
- The bot encodes video in 60-second segments and saves each completed segment under its job directory. On restart, it retries only the interrupted segment; changing the input, resolution, quality ladder, or scene-removal plan invalidates those checkpoints. Audio is muxed from the source after the video segments are joined.
- When `ENABLE_SCENE_CLEANING=true`, FFmpeg detects freezes and solid-black scenes and removes only intervals over the configured thresholds during segment encoding; audio is trimmed to stay synchronized. Detection/encoding failures and unsafe cuts fall back to the original video, and successful removals are noted in the result caption.
- Never sends the untouched original as a compressed result. Successful outputs are sent with Telegram's video method so they can play inline; if compression cannot make the file smaller, the bot explains the failure and keeps lower/custom-size choices available.
- Shows the original file size and progress during compression. The countdown appears only after at least 5% progress and 1 minute of encoding, so it is not extrapolated from the first tiny sample; it remains an estimate.
- Allows up to 12 hours for direct-link downloads, Telegram file upload, and supported-page extraction. Uploaded file lookup retries are bounded to about 77 seconds; preparation-stage ffprobe inspection times out after 75 seconds. Each compression—including retries and its final probe—has a 12-hour total application-level deadline. Hosting-platform CPU and memory limits are separate.
- Reports the compressed output size and returns an MP4 smaller than Telegram's 1.9 GB delivery limit, keeping the source filename when available (`compressed-video.mp4` otherwise).
- Keeps upload, download, and compression progress in one reply under the original video or link, ending with “Done compressing.” The compressed MP4 is also sent as a reply to that source, with its size and source URL in the caption when they fit.
- Saves a reusable Telegram file reference for up to 10 compressed results per user for seven days. **My results**, `/results`, and `/resend <number>` list/send them again, with inline Resend buttons; within a chat, repeated uploads and video links are detected and the saved result is offered instead of recompressing it when possible.
- Accepts up to 11 outstanding videos across the bot (one active plus up to 10 queued, prepared, or preparing), compresses one video at a time, and limits each Telegram user to 10 submissions per rolling hour and 20 per rolling 24 hours. Other videos wait in a bounded FIFO queue; the 30-minute selection timeout does not apply after a video is queued.
- Provides a persistent button menu for Help, My results, Status, Cancel waiting, Stop active, Chat ID, and Runtime settings; the Open inbox button appears only in the configured owner chat. Owner-only actions remain authorization-checked. Typed slash commands remain supported as compatibility fallbacks.
- Status shows active, queued, prepared, or downloading work. Cancel waiting removes the next waiting item; Stop active halts the current compression.
- Local `BOT_DATA_DIR/bot-state.json` persists hourly/daily submission windows, Telegram result references, duplicate detection, polling progress, and ready/queued/active job metadata. The queue is reconstructed in FIFO order after a restart; the durable source and segment files require the `BOT_DATA_DIR` volume to survive redeploys. The 30-minute selection timeout does not apply to queued videos. A startup and 30-minute cleanup sweep removes untracked job artifacts older than two hours while preserving files referenced by restored jobs. Telegram's own `api-temp` directory is left to the local Bot API server.

## Source layout

- `artifacts/api-server/src/lib/telegram-video-bot.ts` — Telegram polling/webhook updates, durable queue recovery, resolution selection, status, and cancellation.
- `artifacts/api-server/src/lib/local-bot-state-store.ts` — atomic local persistence for Telegram result references, duplicate detection, rate limits, job metadata, worker lock, and bot metrics.
- `artifacts/api-server/src/lib/telegram-inbox.ts` — capped, persistent private-message history for owner support replies.
- `artifacts/api-server/src/lib/video-processing.ts` — video probing, FFmpeg compression, and measured progress.
- `lib/api-zod` — the health-response schema used by the server.
- `lib/api-spec` — the OpenAPI source and generator for `lib/api-zod`.
