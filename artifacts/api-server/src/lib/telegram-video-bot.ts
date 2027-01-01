import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FifoQueue } from "./fifo-queue";
import { createConcurrencyLimiter } from "./concurrency-limiter";
import { logger } from "./logger";
import { compressedVideoFileName } from "./compressed-video-file-name";
import { retryWithBackoff } from "./retry-with-backoff";
import { buildCompressionResultCaption } from "./compression-result-caption";
import { getNextPendingVideoExpiry } from "./pending-video-expiration";
import { removeStaleJobArtifacts } from "./job-artifact-cleanup";
import { removeOwnedFile } from "./owned-file-cleanup";
import {
  watchCriticalChildProcessFailure,
  type CriticalChildFailure,
} from "./critical-child-process";
import {
  canAcceptVideo,
  MAX_OUTSTANDING_VIDEOS,
  MAX_WAITING_COMPRESSIONS,
} from "./video-queue-limits";
import {
  MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR,
  MAX_VIDEO_SUBMISSIONS_PER_USER_PER_DAY,
} from "./video-submission-limits";
import { parseRestartNotificationChatId } from "./restart-notification";
import {
  TelegramInboxStore,
  type TelegramInboxMessage,
} from "./telegram-inbox";
import {
  inboxHomeKeyboard,
  inboxHomeText,
  inboxUserLabel,
  inboxUserScreen,
  inboxUsersScreen,
} from "./telegram-inbox-screens";
import {
  formatBytes,
  formatCountdown,
  formatDuration,
} from "./telegram-format";
import { parseLocalBotApiPort } from "./server-port";
import {
  LocalBotStateStore,
  SAVED_VIDEO_RESULT_TTL_MS,
  type SavedVideoResult,
} from "./local-bot-state-store";
import {
  finishTelegramStatus,
  queueTelegramStatusUpdate,
  rememberTelegramStatusMessage,
  type TelegramStatusUpdateOptions,
  type TelegramStatusMessageState,
} from "./telegram-status-update";
import {
  type DurableVideoJob,
  type PersistedPendingVideo,
} from "./persisted-video-job";
import {
  telegramBotMenuCommand,
  telegramBotMenuKeyboard,
  TELEGRAM_BOT_MENU_BUTTONS,
} from "./telegram-bot-menu";
import {
  buildRailwayDeploymentChecklist,
  isAuthorizedRailwayVarsChat,
} from "./railway-deployment-checklist";
import {
  getTelegramWebhookConfig,
  InvalidTelegramWebhookUpdateError,
} from "./telegram-webhook";
import {
  extractTelegramMessageUrls,
  type TelegramMessageEntity,
} from "./telegram-message-links";
import {
  downloadRemoteVideo,
  isZipArchiveFile,
  isZipArchiveUrl,
  RemoteVideoDownloadError,
} from "./remote-video-download";
import {
  downloadTikTokVideo,
  downloadPublicSiteVideo,
  findTikTokUrl,
  getCookiesRuntimeStatus,
  getVideoSiteName,
  isStreamingManifestUrl,
  publicVideoFailureMessage,
  TikTokDownloadError,
  tiktokFailureMessage,
} from "./tiktok-link-handler";
import {
  compressVideo,
  COMPRESSION_CRF_LEVELS,
  estimateRemainingSeconds,
  getAvailablePresetResolutions,
  getOutputDimensions,
  getSameResolutionResolution,
  getSmallerPresetResolutions,
  SAME_RESOLUTION_CHOICE,
  SAME_RESOLUTION_COMPRESSION_CRF_LEVELS,
  inspectVideoInfo,
  isRetryableResolutionError,
  parseCustomResolution,
  VideoProcessingError,
  videoLimits,
  PRESET_RESOLUTIONS,
  type CompressionProgress,
  type VideoInfo,
  type VideoResolution,
} from "./video-processing";

type TelegramApiResponse<T> = {
  ok: boolean;
  result?: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
};

class TelegramApiError extends Error {
  constructor(
    readonly apiCode: number,
    method: string,
  ) {
    super(`Telegram API ${method} failed (${apiCode}).`);
  }
}

class TelegramTransportError extends Error {
  constructor(
    readonly method: string,
    readonly reason: string,
    readonly causeCode?: string,
  ) {
    super(`Telegram ${method} request failed.`);
  }
}

type TelegramUser = {
  id: number;
  first_name?: string;
  username?: string;
};

type TelegramFile = {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
  duration?: number;
  width?: number;
  height?: number;
};

type TelegramChat = {
  id: number;
  type?: string;
};

type TelegramMessage = {
  message_id: number;
  date?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  entities?: TelegramMessageEntity[];
  caption?: string;
  caption_entities?: TelegramMessageEntity[];
  reply_to_message?: { message_id: number };
  video?: TelegramFile;
  document?: TelegramFile;
  animation?: TelegramFile;
  audio?: TelegramFile;
  voice?: TelegramFile;
  video_note?: TelegramFile;
  photo?: TelegramFile[];
  sticker?: TelegramFile;
  contact?: unknown;
  location?: unknown;
  venue?: unknown;
  poll?: unknown;
};

type TelegramCallbackQuery = {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
};

type TelegramUpdate = {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTelegramUser(value: unknown): value is TelegramUser {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.id) &&
    (value.first_name === undefined || typeof value.first_name === "string") &&
    (value.username === undefined || typeof value.username === "string")
  );
}

function isTelegramFile(value: unknown): value is TelegramFile {
  return (
    isRecord(value) &&
    typeof value.file_id === "string" &&
    (value.file_size === undefined ||
      (typeof value.file_size === "number" &&
        Number.isSafeInteger(value.file_size))) &&
    (value.file_name === undefined || typeof value.file_name === "string") &&
    (value.mime_type === undefined || typeof value.mime_type === "string") &&
    (value.duration === undefined || typeof value.duration === "number") &&
    (value.width === undefined || Number.isSafeInteger(value.width)) &&
    (value.height === undefined || Number.isSafeInteger(value.height))
  );
}

function isTelegramMessageEntity(
  value: unknown,
): value is TelegramMessageEntity {
  return (
    isRecord(value) &&
    typeof value.type === "string" &&
    Number.isSafeInteger(value.offset) &&
    Number(value.offset) >= 0 &&
    Number.isSafeInteger(value.length) &&
    Number(value.length) > 0 &&
    (value.url === undefined || typeof value.url === "string")
  );
}

function isTelegramMessage(value: unknown): value is TelegramMessage {
  if (
    !isRecord(value) ||
    !Number.isSafeInteger(value.message_id) ||
    !isRecord(value.chat) ||
    !Number.isSafeInteger(value.chat.id) ||
    (value.chat.type !== undefined && typeof value.chat.type !== "string") ||
    (value.from !== undefined && !isTelegramUser(value.from)) ||
    (value.text !== undefined && typeof value.text !== "string") ||
    (value.caption !== undefined && typeof value.caption !== "string") ||
    (value.entities !== undefined &&
      (!Array.isArray(value.entities) ||
        !value.entities.every(isTelegramMessageEntity))) ||
    (value.caption_entities !== undefined &&
      (!Array.isArray(value.caption_entities) ||
        !value.caption_entities.every(isTelegramMessageEntity)))
  ) {
    return false;
  }
  for (const field of [
    "video",
    "document",
    "animation",
    "audio",
    "voice",
    "video_note",
    "sticker",
  ] as const) {
    if (value[field] !== undefined && !isTelegramFile(value[field]))
      return false;
  }
  return (
    (value.photo === undefined ||
      (Array.isArray(value.photo) && value.photo.every(isTelegramFile))) &&
    (value.reply_to_message === undefined ||
      (isRecord(value.reply_to_message) &&
        Number.isSafeInteger(value.reply_to_message.message_id)))
  );
}

function isTelegramUpdate(value: unknown): value is TelegramUpdate {
  if (!isRecord(value) || !Number.isSafeInteger(value.update_id)) return false;
  if (value.message !== undefined && !isTelegramMessage(value.message)) {
    return false;
  }
  if (value.callback_query !== undefined) {
    const callback = value.callback_query;
    if (
      !isRecord(callback) ||
      typeof callback.id !== "string" ||
      !isTelegramUser(callback.from) ||
      (callback.message !== undefined &&
        !isTelegramMessage(callback.message)) ||
      (callback.data !== undefined && typeof callback.data !== "string")
    ) {
      return false;
    }
  }
  return value.message !== undefined || value.callback_query !== undefined;
}

type PendingVideo = PersistedPendingVideo & {
  statusUpdateQueue?: Promise<void>;
  statusCompleted?: boolean;
  durableJobId?: string;
};

type PreparingVideo = {
  id: string;
  key: string;
  chatId: number;
  sourceMessageId: number;
  source: "upload" | "url" | "tiktok";
  sourceFingerprint?: string;
  filePath?: string;
  fileSize?: number;
  durationSeconds?: number;
  statusMessageId?: number;
  statusMessageIds: number[];
  statusUpdateQueue?: Promise<void>;
  statusCompleted?: boolean;
  statusFallbackSent?: boolean;
  durableJobId?: string;
  startedAt: number;
  cancelled: boolean;
  abortController?: AbortController;
  child?: ChildProcess | null;
};

type QueueEntry = {
  pending: PendingVideo;
  resolution: VideoResolution;
};

type ActiveJob = {
  videoId: string;
  key: string;
  chatId: number;
  inputPath: string;
  outputDirectory?: string;
  cancelled: boolean;
  child: ChildProcess | null;
  abortController: AbortController;
  resolution: string;
  sourceBytes: number;
  statusText: string;
  attempt: number;
  totalAttempts: number;
  progressPercent: number;
  etaDeadlineAt: number | null;
  attemptStartedAt: number;
};

const BOT_DATA_DIR = path.resolve(
  process.env["BOT_DATA_DIR"] ?? path.join(tmpdir(), "telegram-video-bot"),
);
const BOT_API_DATA_DIR = path.join(BOT_DATA_DIR, "api-data");
const BOT_API_TEMP_DIR = path.join(BOT_DATA_DIR, "api-temp");
const JOBS_DIR = path.join(BOT_DATA_DIR, "jobs");
const telegramInbox = new TelegramInboxStore(
  path.join(BOT_DATA_DIR, "telegram-inbox.json"),
);
const pendingInboxReplies = new Map<
  number,
  { userId: number; promptMessageId: number }
>();
const PENDING_TTL_MS = 30 * 60 * 1000;
const LONG_TELEGRAM_FILE_TIMEOUT_MS = 12 * 60 * 60 * 1_000;
const TELEGRAM_FILE_LOOKUP_TIMEOUT_MS = 2 * 60 * 1_000;
const withTelegramFileLookupSlot = createConcurrencyLimiter(2);
const VIDEO_PREPARATION_PROBE_TIMEOUT_MS = 75_000;
const JOB_ARTIFACT_CLEANUP_INTERVAL_MS = 30 * 60 * 1_000;
const BOT_STATE_HEARTBEAT_INTERVAL_MS = 30_000;
let botToken = "";
let workerLeaseOwner = "";
let localApiPort = 18_081;
let stopping = false;
let botStateStore: LocalBotStateStore | null = null;
let localApiProcess: ChildProcess | null = null;
let activeJob: ActiveJob | null = null;
let activeJobTask: Promise<void> | null = null;
let compressionStartInProgress = false;
let compressionStartTask: Promise<void> | null = null;
let pendingVideoPreparationSlots = 0;
let pollingTask: Promise<void> | null = null;
let pollingAbortController: AbortController | null = null;
let webhookProcessingQueue: Promise<void> = Promise.resolve();
let stoppingTask: Promise<void> | null = null;
const pendingVideos = new Map<string, PendingVideo>();
const preparingVideos = new Map<string, PreparingVideo>();
const compressionQueue = new FifoQueue<QueueEntry>(MAX_WAITING_COMPRESSIONS);
let recoveredActiveJob: QueueEntry | null = null;
let jobArtifactCleanupTimer: NodeJS.Timeout | null = null;
let botStateHeartbeatTimer: NodeJS.Timeout | null = null;

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function errorName(error: unknown): string {
  if (error instanceof VideoProcessingError) return error.code;
  if (error instanceof TikTokDownloadError) return `tiktok_${error.code}`;
  if (error instanceof TelegramApiError) {
    return `telegram_api_${error.apiCode}`;
  }
  if (error instanceof TelegramTransportError) {
    return `telegram_${error.method}_${error.reason}${
      error.causeCode ? `_${error.causeCode}` : ""
    }`;
  }
  if (error instanceof Error) return error.name;
  return "unknown_error";
}

function reportStateStoreFailure(error: unknown, action: string): void {
  logger.warn(
    { code: errorName(error) },
    `Could not persist bot state during ${action}`,
  );
}

function recordMonitoringError(error: unknown, source: string): void {
  if (!botStateStore) return;
  void botStateStore
    .recordError(errorName(error), source)
    .catch((monitoringError: unknown) => {
      reportStateStoreFailure(monitoringError, "error recording");
    });
}

function updateBotJobState(): void {
  if (!botStateStore) return;
  void botStateStore
    .setJobState(
      compressionQueue.size,
      activeJob?.videoId ?? "",
      activeJob?.progressPercent ?? 0,
      preparingVideos.size + pendingVideoPreparationSlots,
      pendingVideos.size,
    )
    .catch((error: unknown) => {
      reportStateStoreFailure(error, "job-state update");
    });
}

function durableVideoJob(
  pending: PendingVideo,
  state: DurableVideoJob["state"],
  resolution?: VideoResolution,
): Omit<DurableVideoJob, "order"> {
  const persistedPending: PersistedPendingVideo = {
    id: pending.id,
    key: pending.key,
    userId: pending.userId,
    chatId: pending.chatId,
    sourceMessageId: pending.sourceMessageId,
    fileSize: pending.fileSize,
    fileName: pending.fileName,
    filePath: pending.filePath,
    statusMessageId: pending.statusMessageId,
    statusMessageIds: [...pending.statusMessageIds],
    ...(pending.statusFallbackSent === undefined
      ? {}
      : { statusFallbackSent: pending.statusFallbackSent }),
    expiresAt: pending.expiresAt,
    sourceWidth: pending.sourceWidth,
    sourceHeight: pending.sourceHeight,
    ...(pending.sourceUrl === undefined
      ? {}
      : { sourceUrl: pending.sourceUrl }),
    ...(pending.sourceFingerprint === undefined
      ? {}
      : { sourceFingerprint: pending.sourceFingerprint }),
    ...(pending.durationSeconds === undefined
      ? {}
      : { durationSeconds: pending.durationSeconds }),
    ...(pending.awaitingCustomResolution === undefined
      ? {}
      : { awaitingCustomResolution: pending.awaitingCustomResolution }),
  };
  return {
    id: pending.id,
    state,
    pending: persistedPending,
    ...(resolution === undefined ? {} : { resolution }),
  };
}

async function saveDurableVideoJob(
  pending: PendingVideo,
  state: DurableVideoJob["state"],
  resolution?: VideoResolution,
): Promise<void> {
  await getBotStateStore().saveDurableVideoJob(
    durableVideoJob(pending, state, resolution),
  );
}

function makeSessionKey(chatId: number, userId: number): string {
  return `${chatId}:${userId}`;
}

function fingerprintVideoSource(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

function uploadFingerprint(file: TelegramFile): string {
  return fingerprintVideoSource(
    `telegram:${file.file_unique_id ?? file.file_id}`,
  );
}

function urlFingerprint(value: string): string {
  const normalized = new URL(value);
  normalized.hash = "";
  return fingerprintVideoSource(`url:${normalized.toString()}`);
}

function getBotStateStore(): LocalBotStateStore {
  if (!botStateStore) {
    throw new Error("Local bot state is not initialized.");
  }
  return botStateStore;
}

function releaseDuplicateReservation(
  chatId: number,
  userId: number,
  fingerprint: string | undefined,
): void {
  if (!fingerprint || !botStateStore) return;
  void botStateStore
    .releaseDuplicate(chatId, userId, fingerprint)
    .catch((error: unknown) => {
      logger.warn(
        { code: errorName(error) },
        "Could not release the local duplicate-video reservation",
      );
    });
}

async function resendDuplicateResult(
  chatId: number,
  result: SavedVideoResult,
  replyToMessageId: number,
): Promise<void> {
  try {
    await sendSavedVideoResult(chatId, result, replyToMessageId);
  } catch (error) {
    recordMonitoringError(error, "duplicate-resend");
    logger.warn(
      { code: errorName(error), chatId },
      "Could not resend a result for a duplicate video",
    );
    await sendMessage(
      chatId,
      "I found the saved result, but Telegram could not resend it. Try /results to choose a saved video.",
      undefined,
      replyToMessageId,
    ).catch(() => undefined);
  }
}

async function tryReserveVideoSubmission(
  chatId: number,
  userId: number,
  replyToMessageId: number,
  sourceFingerprint?: string,
): Promise<boolean> {
  const service = getBotStateStore();
  if (sourceFingerprint) {
    const savedResult = (await service.listVideoResults(chatId, userId)).find(
      (result) => result.sourceFingerprint === sourceFingerprint,
    );
    if (savedResult) {
      void service.recordDuplicate().catch((error: unknown) => {
        reportStateStoreFailure(error, "duplicate counter");
      });
      await resendDuplicateResult(chatId, savedResult, replyToMessageId);
      return false;
    }
    const reservation = await service.reserveDuplicate(
      chatId,
      userId,
      sourceFingerprint,
    );
    if (!reservation.reserved) {
      void service.recordDuplicate().catch((error: unknown) => {
        reportStateStoreFailure(error, "duplicate counter");
      });
      const duplicate = reservation.entry;
      const savedResult =
        duplicate?.state === "completed"
          ? duplicate.result
          : (await service.listVideoResults(chatId, userId)).find(
              (result) => result.sourceFingerprint === sourceFingerprint,
            );
      if (savedResult?.chatId === chatId && savedResult.userId === userId) {
        await resendDuplicateResult(chatId, savedResult, replyToMessageId);
      } else {
        await sendMessage(
          chatId,
          "This video is already being prepared, queued, or compressed. I skipped the duplicate to avoid repeating the job.",
          undefined,
          replyToMessageId,
        );
      }
      return false;
    }
  }

  if (await canSubmitVideo(chatId, userId, replyToMessageId)) return true;
  await service.releaseDuplicate(chatId, userId, sourceFingerprint);
  return false;
}

function localBotApiUrl(method: string): string {
  return `http://127.0.0.1:${localApiPort}/bot${botToken}/${method}`;
}

function transportCauseCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.cause == null) return undefined;
  const cause = error.cause;
  if (typeof cause !== "object" || !("code" in cause)) return undefined;
  const code = cause.code;
  return typeof code === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(code)
    ? code
    : undefined;
}

async function telegramCall<T>(
  method: string,
  payload: Record<string, unknown> = {},
  timeoutMs = 45_000,
  signal?: AbortSignal,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(localBotApiUrl(method), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new TelegramTransportError(
      method,
      error instanceof Error ? error.name : "unknown_error",
      transportCauseCode(error),
    );
  }

  const data = (await response
    .json()
    .catch(() => null)) as TelegramApiResponse<T> | null;
  if (!response.ok || !data?.ok || data.result === undefined) {
    const code = data?.error_code ?? response.status;
    throw new TelegramApiError(code, method);
  }
  return data.result;
}

async function sendMessage(
  chatId: number,
  text: string,
  replyMarkup?: Record<string, unknown>,
  replyToMessageId?: number,
): Promise<TelegramMessage> {
  return telegramCall<TelegramMessage>("sendMessage", {
    chat_id: chatId,
    text,
    reply_markup:
      replyMarkup ??
      telegramBotMenuKeyboard(isOwnerInboxChat("private", chatId)),
    disable_web_page_preview: true,
    ...(replyToMessageId === undefined
      ? {}
      : {
          reply_to_message_id: replyToMessageId,
          allow_sending_without_reply: true,
        }),
  });
}

async function sendSavedVideoResult(
  chatId: number,
  result: SavedVideoResult,
  replyToMessageId?: number,
): Promise<void> {
  await telegramCall<TelegramMessage>("sendVideo", {
    chat_id: chatId,
    video: result.fileId,
    caption: `Previously compressed · ${result.fileName}`,
    supports_streaming: true,
    reply_markup: {
      inline_keyboard: [
        [{ text: "↻ Resend this video", callback_data: `resend:${result.id}` }],
      ],
    },
    ...(replyToMessageId === undefined
      ? {}
      : {
          reply_to_message_id: replyToMessageId,
          allow_sending_without_reply: true,
        }),
  });
}

function savedResultsKeyboard(
  results: SavedVideoResult[],
): Record<string, unknown> {
  return {
    inline_keyboard: results.map((result, index) => [
      {
        text: `↻ Resend ${index + 1} · ${result.fileName.slice(0, 32)}`,
        callback_data: `resend:${result.id}`,
      },
    ]),
  };
}

async function editMessage(
  chatId: number,
  messageId: number,
  text: string,
  replyMarkup?: Record<string, unknown>,
): Promise<void> {
  await telegramCall("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
  });
}

async function deleteTelegramMessage(
  chatId: number,
  messageId: number,
): Promise<void> {
  const deleted = await telegramCall<boolean>("deleteMessage", {
    chat_id: chatId,
    message_id: messageId,
  });
  if (!deleted) {
    throw new Error("Telegram did not delete the intermediate status message.");
  }
}

function telegramStatusHandlers(status: TelegramStatusMessageState): {
  edit: typeof editMessage;
  send: typeof sendMessage;
  remove: typeof deleteTelegramMessage;
  onInitialSendFailure: (error: unknown) => void;
  onDeleteFailure: (messageId: number, error: unknown) => void;
  onEditFailure: (error: unknown) => void;
  onFallbackFailure: (editError: unknown, sendError: unknown) => void;
} {
  return {
    edit: editMessage,
    send: sendMessage,
    remove: deleteTelegramMessage,
    onInitialSendFailure: (error) => {
      logger.warn(
        { code: errorName(error), chatId: status.chatId },
        "Could not send the video status message",
      );
    },
    onEditFailure: (error) => {
      logger.warn(
        { code: errorName(error), chatId: status.chatId },
        "Could not edit the video status message",
      );
    },
    onDeleteFailure: (messageId, error) => {
      logger.warn(
        { code: errorName(error), chatId: status.chatId, messageId },
        "Could not delete a superseded video status message",
      );
    },
    onFallbackFailure: (editError, sendError) => {
      logger.warn(
        {
          editCode: errorName(editError),
          sendCode: errorName(sendError),
          chatId: status.chatId,
        },
        "Could not update or replace the video status message",
      );
    },
  };
}

function updateVideoStatus(
  status: TelegramStatusMessageState,
  text: string,
  replyMarkup?: Record<string, unknown>,
  options?: TelegramStatusUpdateOptions,
): Promise<boolean> {
  const fallbackWasSent = status.statusFallbackSent === true;
  return queueTelegramStatusUpdate(
    status,
    text,
    replyMarkup,
    telegramStatusHandlers(status),
    options,
  ).then(async (delivered) => {
    if (!fallbackWasSent && status.statusFallbackSent) {
      const durableJobId = status.durableJobId;
      const statusMessageId = status.statusMessageId;
      if (durableJobId && statusMessageId != null) {
        await getBotStateStore()
          .markDurableJobStatusFallbackSent(
            durableJobId,
            statusMessageId,
            status.statusMessageIds,
          )
          .catch((error: unknown) =>
            reportStateStoreFailure(error, "status fallback persistence"),
          );
      }
    }
    return delivered;
  });
}

function finishVideoStatus(
  status: TelegramStatusMessageState,
  savedResultId?: string,
): Promise<boolean> {
  return finishTelegramStatus(
    status,
    "Done compressing.",
    savedResultId
      ? {
          inline_keyboard: [
            [
              {
                text: "↻ Resend compressed video",
                callback_data: `resend:${savedResultId}`,
              },
            ],
          ],
        }
      : { inline_keyboard: [] },
    telegramStatusHandlers(status),
    deleteTelegramMessage,
    (messageId, error) => {
      logger.warn(
        { code: errorName(error), chatId: status.chatId, messageId },
        "Could not delete an intermediate video status message",
      );
    },
  );
}

async function answerCallback(
  callbackId: string,
  text?: string,
): Promise<void> {
  await telegramCall("answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text } : {}),
  });
}

function resolutionKeyboard(
  sourceWidth: number,
  sourceHeight: number,
  excludedResolution?: string,
  smallerThan?: VideoResolution,
): Record<string, unknown> {
  const availableResolutions = smallerThan
    ? getSmallerPresetResolutions(sourceWidth, sourceHeight, smallerThan)
    : getAvailablePresetResolutions(sourceWidth, sourceHeight);
  const resolutions = [
    ...(smallerThan
      ? []
      : [
          {
            text: `Original ${sourceWidth}×${sourceHeight}`,
            callback_data: `resolution:${SAME_RESOLUTION_CHOICE}`,
          },
        ]),
    ...availableResolutions
      .filter((resolution) => resolution.label !== excludedResolution)
      .map((resolution) => ({
        text: resolution.label,
        callback_data: `resolution:${resolution.label}`,
      })),
  ];
  return {
    inline_keyboard: [
      ...resolutions.map((resolution) => [resolution]),
      [{ text: "Custom resolution", callback_data: "resolution:custom" }],
      [{ text: "Cancel", callback_data: "resolution:cancel" }],
    ],
  };
}

function findResolution(value: string): VideoResolution | null {
  return (
    PRESET_RESOLUTIONS.find((resolution) => resolution.label === value) ??
    parseCustomResolution(value)
  );
}

function reducesSourceDimensions(
  pending: PendingVideo,
  resolution: VideoResolution,
): boolean {
  const output = getOutputDimensions(
    pending.sourceWidth,
    pending.sourceHeight,
    resolution,
  );
  return (
    output.width < pending.sourceWidth || output.height < pending.sourceHeight
  );
}

function pendingForSession(key: string): PendingVideo[] {
  return [...pendingVideos.values()].filter((pending) => pending.key === key);
}

function preparationsForSession(key: string): PreparingVideo[] {
  return [...preparingVideos.values()].filter(
    (preparation) => preparation.key === key,
  );
}

function outstandingVideoCount(): number {
  const ids = new Set([
    ...pendingVideos.keys(),
    ...preparingVideos.keys(),
    ...compressionQueue.toArray().map((entry) => entry.pending.id),
    ...(recoveredActiveJob ? [recoveredActiveJob.pending.id] : []),
  ]);
  if (activeJob) ids.add(activeJob.videoId);
  return ids.size + pendingVideoPreparationSlots;
}

function canPrepareAnotherVideo(
  chatId: number,
  replyToMessageId?: number,
): boolean {
  if (!canAcceptVideo(outstandingVideoCount())) {
    void sendMessage(
      chatId,
      "The video queue is full. Please wait for one of the current videos to finish.",
      undefined,
      replyToMessageId,
    ).catch(() => undefined);
    return false;
  }
  return true;
}

async function prepareMessageUrls(
  message: TelegramMessage,
  urls: string[],
): Promise<void> {
  for (const url of urls) {
    if (stopping) return;
    const source = findTikTokUrl(url) ? "tiktok" : "url";
    try {
      await prepareVideoFromUrl(message, url, source);
    } catch (error) {
      const isTikTok = source === "tiktok";
      recordMonitoringError(
        error,
        isTikTok ? "tiktok-preparation" : "link-preparation",
      );
      logger.warn(
        {
          code: errorName(error),
          updateType: isTikTok ? "tiktok_url" : "video_url",
        },
        isTikTok
          ? "Could not prepare a TikTok link"
          : "Could not prepare a linked video",
      );
      await sendMessage(
        message.chat.id,
        isTikTok
          ? tiktokFailureMessage(error)
          : publicVideoFailureMessage(error, getVideoSiteName(url)),
        undefined,
        message.message_id,
      ).catch(() => undefined);
    }
  }
}

function trackedJobArtifactPaths(): string[] {
  const paths = [
    ...[...pendingVideos.values()].map((video) => video.filePath),
    ...[...pendingVideos.values()].map((video) =>
      path.join(JOBS_DIR, video.id),
    ),
    ...[...preparingVideos.values()].flatMap((preparation) =>
      preparation.filePath ? [preparation.filePath] : [],
    ),
    ...compressionQueue
      .toArray()
      .flatMap((entry) => [
        entry.pending.filePath,
        path.join(JOBS_DIR, entry.pending.id),
      ]),
    ...(recoveredActiveJob
      ? [
          recoveredActiveJob.pending.filePath,
          path.join(JOBS_DIR, recoveredActiveJob.pending.id),
        ]
      : []),
  ];
  if (activeJob) {
    paths.push(activeJob.inputPath);
    if (activeJob.outputDirectory) paths.push(activeJob.outputDirectory);
  }
  return paths;
}

async function cleanupOrphanedJobFiles(): Promise<void> {
  try {
    const removed = await removeStaleJobArtifacts(
      JOBS_DIR,
      trackedJobArtifactPaths(),
    );
    if (removed > 0) {
      logger.info({ removed }, "Removed stale video job artifacts");
    }
  } catch (error) {
    logger.warn(
      { code: errorName(error) },
      "Could not clean stale video job artifacts",
    );
  }
}

function isWithinDirectory(filePath: string, directory: string): boolean {
  const relative = path.relative(
    path.resolve(directory),
    path.resolve(filePath),
  );
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

async function restoreDurableVideoJobs(): Promise<void> {
  const service = getBotStateStore();
  const jobs = await service.listDurableVideoJobs();
  const restored: QueueEntry[] = [];
  const retainedReservations = new Set<string>();

  for (const job of jobs) {
    const pending: PendingVideo = {
      ...job.pending,
      durableJobId: job.id,
    };
    const safePath =
      isWithinDirectory(pending.filePath, BOT_API_DATA_DIR) ||
      isWithinDirectory(pending.filePath, JOBS_DIR);
    if (!safePath) {
      logger.warn(
        { jobId: job.id },
        "Removed a durable video job with an out-of-scope file path",
      );
      await service.removeDurableVideoJob(job.id);
      continue;
    }

    const sourceFile = await stat(pending.filePath).catch(() => null);
    const expired = job.state === "ready" && pending.expiresAt <= Date.now();
    if (
      !sourceFile?.isFile() ||
      sourceFile.size > videoLimits.maxInputBytes ||
      sourceFile.size !== pending.fileSize ||
      expired
    ) {
      await service.removeDurableVideoJob(job.id);
      await removeOwnedInput(pending.filePath);
      if (pending.sourceFingerprint) {
        await service.releaseDuplicate(
          pending.chatId,
          pending.userId,
          pending.sourceFingerprint,
        );
      }
      continue;
    }

    if (
      job.state !== "ready" &&
      pending.sourceFingerprint &&
      (await service.listVideoResults(pending.chatId, pending.userId)).some(
        (result) => result.sourceFingerprint === pending.sourceFingerprint,
      )
    ) {
      await service.removeDurableVideoJob(job.id);
      await removeOwnedInput(pending.filePath);
      continue;
    }

    if (pending.sourceFingerprint) {
      retainedReservations.add(
        `${pending.chatId}:${pending.userId}:${pending.sourceFingerprint}`,
      );
    }
    if (job.state !== "ready") {
      if (!job.resolution) {
        await service.removeDurableVideoJob(job.id);
        continue;
      }
      restored.push({ pending, resolution: job.resolution });
      continue;
    }
    pendingVideos.set(job.id, pending);
  }

  if (restored.length > 0) {
    const first = restored.shift();
    if (first) recoveredActiveJob = first;
    for (const entry of restored) {
      if (!compressionQueue.enqueue(entry)) {
        throw new Error(
          "The durable video queue exceeds its configured capacity.",
        );
      }
      await saveDurableVideoJob(entry.pending, "queued", entry.resolution);
    }
  }
  await service.clearInProgressDuplicates(retainedReservations);
  updateBotJobState();
}

async function resumeRestoredVideoJobs(): Promise<void> {
  if (recoveredActiveJob) {
    const recovered = recoveredActiveJob;
    recoveredActiveJob = null;
    await beginCompression(recovered.pending, recovered.resolution);
    return;
  }
  startNextQueuedCompression();
}

function startJobArtifactCleanup(): void {
  if (jobArtifactCleanupTimer) clearInterval(jobArtifactCleanupTimer);
  jobArtifactCleanupTimer = setInterval(
    () => void cleanupOrphanedJobFiles(),
    JOB_ARTIFACT_CLEANUP_INTERVAL_MS,
  );
  jobArtifactCleanupTimer.unref();
}

async function canSubmitVideo(
  chatId: number,
  userId: number,
  replyToMessageId?: number,
): Promise<boolean> {
  const result = await getBotStateStore().recordVideoSubmission(userId);
  if (result.allowed) return true;

  const retryMinutes = Math.max(1, Math.ceil(result.retryAfterMs / 60_000));
  const limitName = result.limit === "hour" ? "per hour" : "per day";
  const limitCount =
    result.limit === "hour"
      ? MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR
      : MAX_VIDEO_SUBMISSIONS_PER_USER_PER_DAY;
  void sendMessage(
    chatId,
    `You’ve reached the limit of ${limitCount} video submissions ${limitName}. Please try again in about ${retryMinutes} minute${retryMinutes === 1 ? "" : "s"}.`,
    undefined,
    replyToMessageId,
  ).catch(() => undefined);
  return false;
}

async function prepareVideo(
  message: TelegramMessage,
  file: TelegramFile,
): Promise<void> {
  const userId = message.from?.id;
  if (userId == null) return;
  const key = makeSessionKey(message.chat.id, userId);
  if (!canPrepareAnotherVideo(message.chat.id, message.message_id)) return;

  if (
    file.file_size != null &&
    file.file_size > videoLimits.maxTelegramUploadBytes
  ) {
    await sendMessage(
      message.chat.id,
      `This bot accepts Telegram video uploads up to ${videoLimits.maxTelegramUploadSizeLabel}.`,
      undefined,
      message.message_id,
    );
    return;
  }

  const sourceFingerprint = uploadFingerprint(file);
  pendingVideoPreparationSlots += 1;
  let submissionReserved = false;
  try {
    submissionReserved = await tryReserveVideoSubmission(
      message.chat.id,
      userId,
      message.message_id,
      sourceFingerprint,
    );
  } finally {
    pendingVideoPreparationSlots -= 1;
  }
  if (!submissionReserved) return;
  if (stopping) {
    await getBotStateStore().releaseDuplicate(
      message.chat.id,
      userId,
      sourceFingerprint,
    );
    return;
  }

  const id = randomUUID();
  const preparation: PreparingVideo = {
    id,
    durableJobId: id,
    key,
    chatId: message.chat.id,
    sourceMessageId: message.message_id,
    source: "upload",
    sourceFingerprint,
    fileSize: file.file_size,
    durationSeconds: file.duration,
    startedAt: Date.now(),
    cancelled: false,
    statusMessageIds: [],
  };
  preparingVideos.set(id, preparation);
  updateBotJobState();
  try {
    const reportedSize =
      file.file_size == null ? "" : ` (${formatBytes(file.file_size)})`;
    const reportedDuration =
      file.duration != null ? ` · ${formatDuration(file.duration)}` : "";
    const status = await sendMessage(
      message.chat.id,
      `Preparing your video${reportedSize}${reportedDuration}. Compression starts after you choose a resolution; I’ll estimate the time as it encodes.`,
      telegramBotMenuKeyboard(
        isOwnerInboxChat(message.chat.type, message.chat.id),
      ),
      message.message_id,
    );
    rememberTelegramStatusMessage(preparation, status.message_id);

    let fetched: { file_path?: string };
    try {
      fetched = await retryWithBackoff(
        () =>
          withTelegramFileLookupSlot(() =>
            telegramCall<{ file_path?: string }>(
              "getFile",
              { file_id: file.file_id },
              TELEGRAM_FILE_LOOKUP_TIMEOUT_MS,
            ),
          ),
        {
          maxAttempts: 3,
          delayMs: (failedAttempt) => failedAttempt * 500,
          shouldRetry: (error) =>
            error instanceof TelegramTransportError ||
            (error instanceof TelegramApiError && error.apiCode >= 500),
          onRetry: (error, nextAttempt, delayMilliseconds) => {
            logger.warn(
              {
                code: errorName(error),
                attempt: nextAttempt,
                delayMilliseconds,
              },
              "Telegram getFile failed transiently; retrying upload preparation",
            );
          },
        },
      );
    } catch (error) {
      recordMonitoringError(error, "upload-preparation");
      logger.warn(
        { code: errorName(error) },
        "Could not prepare an uploaded video",
      );
      await updateVideoStatus(
        preparation,
        error instanceof TelegramTransportError &&
          error.reason === "TimeoutError"
          ? "Telegram took too long to retrieve this upload. It didn't enter the compression queue. Please send it again or try a direct video link."
          : "Telegram couldn't retrieve this upload, so it didn't enter the compression queue. It didn't cancel any other video. Please send it again or try a direct video link.",
      ).catch(() => undefined);
      return;
    }

    if (preparation.cancelled) {
      if (fetched.file_path) await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(
        preparation,
        "Upload preparation cancelled.",
      ).catch(() => undefined);
      return;
    }

    if (!fetched.file_path || !path.isAbsolute(fetched.file_path)) {
      await updateVideoStatus(
        preparation,
        "Telegram did not return a local video file. The local Bot API server must be running for large uploads.",
      );
      return;
    }
    if (
      !path
        .resolve(fetched.file_path)
        .startsWith(`${path.resolve(BOT_API_DATA_DIR)}${path.sep}`)
    ) {
      await updateVideoStatus(
        preparation,
        "The local Bot API server returned a file outside its configured storage. Please check its file storage settings.",
      );
      return;
    }

    const localFile = await stat(fetched.file_path).catch(() => null);
    if (!localFile?.isFile()) {
      await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(
        preparation,
        "Telegram could not access the uploaded video. Please send it again.",
      );
      return;
    }
    if (localFile.size > videoLimits.maxTelegramUploadBytes) {
      await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(
        preparation,
        `This bot accepts Telegram video uploads up to ${videoLimits.maxTelegramUploadSizeLabel}.`,
      );
      return;
    }
    preparation.fileSize = localFile.size;

    await updateVideoStatus(
      preparation,
      `Checking video details (${formatBytes(localFile.size)}) before showing compression choices.`,
    ).catch(() => undefined);
    let sourceInfo: VideoInfo;
    try {
      sourceInfo = await inspectVideoInfo(
        fetched.file_path,
        (child) => {
          preparation.child = child;
          if (preparation.cancelled && child) child.kill("SIGTERM");
        },
        VIDEO_PREPARATION_PROBE_TIMEOUT_MS,
      );
    } catch (error) {
      await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(
        preparation,
        preparation.cancelled
          ? "Upload preparation cancelled."
          : error instanceof VideoProcessingError
            ? error.message
            : "This file does not contain a readable video stream.",
      ).catch(() => undefined);
      return;
    }
    if (preparation.cancelled) {
      await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(
        preparation,
        "Upload preparation cancelled.",
      ).catch(() => undefined);
      return;
    }

    const pending: PendingVideo = {
      id,
      key,
      userId,
      chatId: message.chat.id,
      sourceMessageId: message.message_id,
      sourceFingerprint: preparation.sourceFingerprint,
      fileSize: localFile.size,
      fileName: file.file_name ?? "",
      filePath: fetched.file_path,
      statusMessageId: preparation.statusMessageId ?? status.message_id,
      statusMessageIds: preparation.statusMessageIds,
      statusUpdateQueue: preparation.statusUpdateQueue,
      statusFallbackSent: preparation.statusFallbackSent,
      durableJobId: id,
      expiresAt: Date.now() + PENDING_TTL_MS,
      durationSeconds: sourceInfo.durationSeconds,
      sourceWidth: sourceInfo.width,
      sourceHeight: sourceInfo.height,
    };
    const presetChoices = getAvailablePresetResolutions(
      sourceInfo.width,
      sourceInfo.height,
    );
    try {
      await saveDurableVideoJob(pending, "ready");
    } catch (error) {
      await removeOwnedInput(pending.filePath);
      throw error;
    }
    pendingVideos.set(id, pending);
    updateBotJobState();
    const readyMessage =
      presetChoices.length === 0
        ? `Video ready · original ${sourceInfo.width}×${sourceInfo.height} · ${formatBytes(localFile.size)}. No lower preset is available. Choose Original ${sourceInfo.width}×${sourceInfo.height} to compress without downscaling, or Custom resolution to reduce dimensions.`
        : `Video ready · original ${sourceInfo.width}×${sourceInfo.height} · ${formatBytes(localFile.size)}. Choose Original ${sourceInfo.width}×${sourceInfo.height} to compress without downscaling or a lower output resolution. Custom resolution is also available.`;
    await updateVideoStatus(
      pending,
      readyMessage,
      resolutionKeyboard(sourceInfo.width, sourceInfo.height),
      { forceDeliver: true, required: true },
    );
    if (preparation.cancelled) {
      pendingVideos.delete(id);
      await getBotStateStore().removeDurableVideoJob(id);
      updateBotJobState();
      await removeOwnedInput(fetched.file_path);
      await updateVideoStatus(pending, "Upload preparation cancelled.").catch(
        () => undefined,
      );
    }
  } finally {
    preparingVideos.delete(id);
    updateBotJobState();
    if (!pendingVideos.has(id)) {
      releaseDuplicateReservation(
        message.chat.id,
        userId,
        preparation.sourceFingerprint,
      );
    }
  }
}

function zipArchiveFileName(urlValue: string): string {
  try {
    const fileName = path.basename(new URL(urlValue).pathname);
    const safeName = fileName.replace(/[^A-Za-z0-9._-]/gu, "_").slice(-100);
    if (safeName && safeName.toLowerCase().endsWith(".zip")) return safeName;
  } catch {
    // Use a safe fallback for links whose path does not expose a ZIP name.
  }
  return "video-archive.zip";
}

async function prepareVideoFromUrl(
  message: TelegramMessage,
  url: string,
  source: "url" | "tiktok" = "url",
): Promise<void> {
  const zipUrl = source === "url" && isZipArchiveUrl(url);
  const userId = message.from?.id;
  if (userId == null) return;
  const key = makeSessionKey(message.chat.id, userId);
  const sourceFingerprint = zipUrl ? undefined : urlFingerprint(url);

  if (!canPrepareAnotherVideo(message.chat.id, message.message_id)) return;
  pendingVideoPreparationSlots += 1;
  let submissionReserved = false;
  try {
    submissionReserved = await tryReserveVideoSubmission(
      message.chat.id,
      userId,
      message.message_id,
      sourceFingerprint,
    );
  } finally {
    pendingVideoPreparationSlots -= 1;
  }
  if (!submissionReserved) return;
  if (stopping) {
    await getBotStateStore().releaseDuplicate(
      message.chat.id,
      userId,
      sourceFingerprint,
    );
    return;
  }

  const id = randomUUID();
  const inputPath = path.join(JOBS_DIR, `${randomUUID()}.download`);
  let cleanupPath = inputPath;
  const abortController = new AbortController();
  const preparation: PreparingVideo = {
    id,
    durableJobId: id,
    key,
    chatId: message.chat.id,
    sourceMessageId: message.message_id,
    source,
    sourceFingerprint,
    filePath: inputPath,
    startedAt: Date.now(),
    cancelled: false,
    abortController,
    statusMessageIds: [],
  };
  preparingVideos.set(id, preparation);
  updateBotJobState();
  let fileTransferredToPending = false;
  let archiveDetected = false;
  const siteName = source === "tiktok" ? "TikTok" : getVideoSiteName(url);

  try {
    const status = await sendMessage(
      message.chat.id,
      source === "tiktok"
        ? "Fetching this public TikTok post without signing in. You’ll choose an output resolution when the video is ready."
        : zipUrl
          ? `Downloading this public ZIP archive (maximum ${formatBytes(videoLimits.maxTelegramOutputBytes)}). It will be sent unchanged so you can extract the video.`
          : `Preparing this public ${siteName} video link (maximum ${videoLimits.maxInputSizeLabel}). You’ll choose an output resolution when the video is ready.`,
      undefined,
      message.message_id,
    );
    rememberTelegramStatusMessage(preparation, status.message_id);

    let lastProgressAt = Date.now();
    let lastProgressPercent = -10;
    let progressActivity =
      source === "tiktok"
        ? "Fetching TikTok video"
        : zipUrl
          ? "Downloading ZIP archive"
          : `Downloading ${siteName} video`;
    const reportDownloadProgress = (
      downloadedBytes: number,
      totalBytes?: number,
    ): void => {
      preparation.fileSize = downloadedBytes;
      const now = Date.now();
      const percent =
        totalBytes && totalBytes > 0
          ? Math.floor((downloadedBytes / totalBytes) * 100)
          : null;
      if (
        now - lastProgressAt >= 15_000 ||
        (percent != null && percent >= lastProgressPercent + 10)
      ) {
        lastProgressAt = now;
        if (percent != null) lastProgressPercent = percent;
        const progressLabel =
          percent == null ? formatBytes(downloadedBytes) : `${percent}%`;
        void updateVideoStatus(
          preparation,
          `${progressActivity}: ${progressLabel} (${formatBytes(downloadedBytes)}). Tap “Cancel waiting” to stop.`,
        );
      }
    };
    const downloadWithYtDlp = (): Promise<number> =>
      downloadPublicSiteVideo(url, inputPath, {
        maxBytes: videoLimits.maxInputBytes,
        signal: abortController.signal,
        onProgress: (bytes, totalBytes) =>
          reportDownloadProgress(bytes, totalBytes),
      });
    let downloadedBytes: number;
    if (source === "tiktok") {
      downloadedBytes = await downloadTikTokVideo(url, inputPath, {
        maxBytes: videoLimits.maxInputBytes,
        signal: abortController.signal,
        onProgress: (bytes) => reportDownloadProgress(bytes),
      });
    } else if (zipUrl) {
      try {
        downloadedBytes = await downloadRemoteVideo(url, inputPath, {
          maxBytes: videoLimits.maxTelegramOutputBytes,
          signal: abortController.signal,
          onProgress: (progress) =>
            reportDownloadProgress(
              progress.downloadedBytes,
              progress.totalBytes,
            ),
        });
      } catch (error) {
        if (
          error instanceof RemoteVideoDownloadError &&
          error.code === "input_too_large"
        ) {
          throw new RemoteVideoDownloadError(
            `This ZIP archive exceeds Telegram’s ${formatBytes(videoLimits.maxTelegramOutputBytes)} document limit.`,
            "input_too_large",
          );
        }
        throw error;
      }
    } else if (isStreamingManifestUrl(url)) {
      downloadedBytes = await downloadWithYtDlp();
    } else {
      downloadedBytes = await downloadRemoteVideo(url, inputPath, {
        maxBytes: videoLimits.maxInputBytes,
        maxBytesForZip: videoLimits.maxTelegramOutputBytes,
        zipLimitMessage: `This ZIP archive exceeds Telegram’s ${formatBytes(videoLimits.maxTelegramOutputBytes)} document limit.`,
        signal: abortController.signal,
        onProgress: (progress) =>
          reportDownloadProgress(progress.downloadedBytes, progress.totalBytes),
      }).catch(async (error: unknown) => {
        if (
          abortController.signal.aborted ||
          (error instanceof RemoteVideoDownloadError &&
            error.code === "input_too_large")
        ) {
          throw error;
        }
        return downloadWithYtDlp();
      });
    }

    if (preparation.cancelled) {
      await unlink(inputPath).catch(() => undefined);
      await updateVideoStatus(
        preparation,
        zipUrl ? "ZIP download cancelled." : "Video download cancelled.",
      ).catch(() => undefined);
      return;
    }
    const localFile = await stat(inputPath).catch(() => null);
    if (!localFile?.isFile() || localFile.size !== downloadedBytes) {
      throw new RemoteVideoDownloadError(
        "The video download did not finish correctly. Please try the link again.",
      );
    }
    if (localFile.size > videoLimits.maxInputBytes) {
      throw new RemoteVideoDownloadError(
        `This bot accepts linked videos up to ${videoLimits.maxInputSizeLabel}.`,
        "input_too_large",
      );
    }

    archiveDetected = source === "url" && (await isZipArchiveFile(inputPath));
    if (zipUrl && !archiveDetected) {
      throw new RemoteVideoDownloadError(
        "That link did not return a valid ZIP archive.",
      );
    }
    if (archiveDetected) {
      if (localFile.size > videoLimits.maxTelegramOutputBytes) {
        throw new RemoteVideoDownloadError(
          `This ZIP archive exceeds Telegram’s ${formatBytes(videoLimits.maxTelegramOutputBytes)} document limit.`,
          "input_too_large",
        );
      }
      if (preparation.cancelled) {
        await updateVideoStatus(preparation, "ZIP download cancelled.").catch(
          () => undefined,
        );
        return;
      }
      const archivePath = path.join(
        JOBS_DIR,
        `${randomUUID()}-${zipArchiveFileName(url)}`,
      );
      await rename(inputPath, archivePath);
      cleanupPath = archivePath;
      preparation.filePath = archivePath;
      preparation.fileSize = localFile.size;
      await updateVideoStatus(
        preparation,
        `ZIP archive downloaded (${formatBytes(localFile.size)}). Sending it unchanged as a document.`,
      ).catch(() => undefined);
      if (preparation.cancelled) {
        await updateVideoStatus(preparation, "ZIP transfer cancelled.").catch(
          () => undefined,
        );
        return;
      }
      await telegramCall(
        "sendDocument",
        {
          chat_id: message.chat.id,
          document: pathToFileURL(archivePath).href,
          reply_to_message_id: message.message_id,
          allow_sending_without_reply: true,
          disable_content_type_detection: true,
          caption: `ZIP archive (${formatBytes(localFile.size)}). Extract the video, then send it here to compress.`,
        },
        LONG_TELEGRAM_FILE_TIMEOUT_MS,
        abortController.signal,
      );
      await updateVideoStatus(
        preparation,
        "ZIP archive sent unchanged. Extract it and send the video back to compress.",
      ).catch(() => undefined);
      return;
    }
    preparation.fileSize = localFile.size;
    await updateVideoStatus(
      preparation,
      `Checking linked video details (${formatBytes(localFile.size)}) before showing compression choices.`,
    ).catch(() => undefined);
    const sourceInfo = await inspectVideoInfo(
      inputPath,
      (child) => {
        preparation.child = child;
        if (preparation.cancelled && child) child.kill("SIGTERM");
      },
      VIDEO_PREPARATION_PROBE_TIMEOUT_MS,
    );
    if (preparation.cancelled) {
      await updateVideoStatus(
        preparation,
        "Video preparation cancelled.",
      ).catch(() => undefined);
      return;
    }

    const parsedUrl = new URL(url);
    const fileName =
      source === "tiktok"
        ? "tiktok-video.mp4"
        : path.basename(parsedUrl.pathname);
    const pending: PendingVideo = {
      id,
      key,
      userId,
      chatId: message.chat.id,
      sourceMessageId: message.message_id,
      sourceUrl: url,
      sourceFingerprint: preparation.sourceFingerprint,
      fileSize: localFile.size,
      fileName,
      filePath: inputPath,
      statusMessageId: preparation.statusMessageId ?? status.message_id,
      statusMessageIds: preparation.statusMessageIds,
      statusUpdateQueue: preparation.statusUpdateQueue,
      statusFallbackSent: preparation.statusFallbackSent,
      durableJobId: id,
      expiresAt: Date.now() + PENDING_TTL_MS,
      durationSeconds: sourceInfo.durationSeconds,
      sourceWidth: sourceInfo.width,
      sourceHeight: sourceInfo.height,
    };
    const presetChoices = getAvailablePresetResolutions(
      sourceInfo.width,
      sourceInfo.height,
    );
    try {
      await saveDurableVideoJob(pending, "ready");
    } catch (error) {
      await removeOwnedInput(pending.filePath);
      throw error;
    }
    pendingVideos.set(id, pending);
    updateBotJobState();
    const readyMessage =
      presetChoices.length === 0
        ? `Video ready · original ${sourceInfo.width}×${sourceInfo.height} · ${formatBytes(localFile.size)}. No lower preset is available. Choose Original ${sourceInfo.width}×${sourceInfo.height} to compress without downscaling, or Custom resolution to reduce dimensions.`
        : `Video ready · original ${sourceInfo.width}×${sourceInfo.height} · ${formatBytes(localFile.size)}. Choose Original ${sourceInfo.width}×${sourceInfo.height} to compress without downscaling or a lower output resolution. Custom resolution is also available.`;
    await updateVideoStatus(
      pending,
      readyMessage,
      resolutionKeyboard(sourceInfo.width, sourceInfo.height),
      { forceDeliver: true, required: true },
    );
    if (preparation.cancelled) {
      pendingVideos.delete(id);
      await getBotStateStore().removeDurableVideoJob(id);
      updateBotJobState();
      await removeOwnedInput(inputPath);
      await updateVideoStatus(pending, "Video download cancelled.").catch(
        () => undefined,
      );
      return;
    }
    fileTransferredToPending = true;
  } catch (error) {
    const cancelled = preparation.cancelled || abortController.signal.aborted;
    let userMessage: string;
    if (cancelled) {
      userMessage =
        archiveDetected || zipUrl
          ? "ZIP transfer cancelled."
          : "Video download cancelled.";
    } else if (
      archiveDetected &&
      (error instanceof TelegramApiError ||
        error instanceof TelegramTransportError)
    ) {
      userMessage =
        "The ZIP downloaded, but Telegram could not send it. Try again later or use a smaller archive.";
    } else if (error instanceof TikTokDownloadError) {
      userMessage =
        source === "tiktok"
          ? tiktokFailureMessage(error)
          : publicVideoFailureMessage(error, siteName);
    } else if (error instanceof VideoProcessingError) {
      userMessage = error.message;
    } else if (error instanceof RemoteVideoDownloadError) {
      userMessage = error.message;
    } else {
      userMessage =
        "I couldn’t download that video link. Check it and try again.";
    }
    await updateVideoStatus(preparation, userMessage).catch(() => undefined);
    if (!cancelled) {
      recordMonitoringError(error, "link-preparation");
      logger.warn(
        { code: error instanceof Error ? error.name : "unknown_error" },
        "Could not download or send a linked file",
      );
    }
  } finally {
    preparingVideos.delete(id);
    updateBotJobState();
    if (!fileTransferredToPending) {
      await unlink(cleanupPath).catch(() => undefined);
    }
    if (!pendingVideos.has(id)) {
      releaseDuplicateReservation(
        message.chat.id,
        userId,
        preparation.sourceFingerprint,
      );
    }
  }
}

function describeCompressionStatus(job: ActiveJob): string {
  const percent = `${job.progressPercent}%`;
  const eta =
    job.etaDeadlineAt == null
      ? "Measuring encoding speed; the estimate appears after 5% progress and at least 1 minute."
      : `Estimated time remaining ${formatCountdown((job.etaDeadlineAt - Date.now()) / 1_000)}.`;
  const sameResolutionNote =
    job.resolution === "Same resolution"
      ? " Same-resolution mode keeps the original dimensions and copies the source audio stream."
      : "";
  return `Original size ${formatBytes(job.sourceBytes)} · compressing to ${job.resolution} · pass ${job.attempt}/${job.totalAttempts} · ${percent}. ${eta}${sameResolutionNote}`;
}

async function removeOwnedInput(filePath: string): Promise<void> {
  await removeOwnedFile(filePath, [BOT_API_DATA_DIR, JOBS_DIR]);
}

async function clearExpiredPendingVideos(): Promise<void> {
  const now = Date.now();
  const compressionBusy = Boolean(activeJob || compressionQueue.size > 0);
  for (const [id, pending] of pendingVideos) {
    const nextExpiry = getNextPendingVideoExpiry(
      pending.expiresAt,
      now,
      PENDING_TTL_MS,
      compressionBusy,
    );
    if (nextExpiry == null) {
      await getBotStateStore().removeDurableVideoJob(id);
      pendingVideos.delete(id);
      updateBotJobState();
      releaseDuplicateReservation(
        pending.chatId,
        pending.userId,
        pending.sourceFingerprint,
      );
      void removeOwnedInput(pending.filePath);
      void updateVideoStatus(
        pending,
        "This video selection expired. Send the video again when you are ready.",
      ).catch(() => undefined);
    } else {
      pending.expiresAt = nextExpiry;
    }
  }
}

function isVideoFile(file: TelegramFile | undefined): file is TelegramFile {
  if (!file) return false;
  if (file.mime_type?.startsWith("video/")) return true;
  return /\.(mp4|m4v|mov|mkv|webm|avi|mpeg|mpg|3gp)$/i.test(
    file.file_name ?? "",
  );
}

function isOwnerInboxChat(
  chatType: string | undefined,
  chatId: number,
): boolean {
  return isAuthorizedRailwayVarsChat(
    chatType,
    chatId,
    process.env["TELEGRAM_RESTART_NOTIFICATION_CHAT_ID"],
  );
}

function ownerInboxKeyboard(): Record<string, unknown> {
  return telegramBotMenuKeyboard(true);
}

async function handleInboxCallback(
  callback: TelegramCallbackQuery,
): Promise<void> {
  const message = callback.message;
  if (
    !message ||
    !isOwnerInboxChat(message.chat.type, message.chat.id) ||
    callback.from.id !== message.chat.id
  ) {
    await answerCallback(callback.id, "Owner inbox only.");
    return;
  }

  const data = callback.data ?? "";
  if (data === "inbox:home") {
    await answerCallback(callback.id);
    await editMessage(
      message.chat.id,
      message.message_id,
      inboxHomeText(),
      inboxHomeKeyboard(telegramInbox),
    );
    return;
  }

  const usersMatch = data.match(/^inbox:users:(\d+)$/u);
  if (usersMatch) {
    const screen = inboxUsersScreen(telegramInbox, Number(usersMatch[1]));
    await answerCallback(callback.id);
    await editMessage(
      message.chat.id,
      message.message_id,
      screen.text,
      screen.replyMarkup,
    );
    return;
  }

  const userMatch = data.match(/^inbox:user:(\d+):(\d+)$/u);
  if (userMatch) {
    const screen = inboxUserScreen(
      telegramInbox,
      Number(userMatch[1]),
      Number(userMatch[2]),
    );
    await answerCallback(
      callback.id,
      screen
        ? undefined
        : "That user's recent messages are no longer available.",
    );
    if (screen) {
      await editMessage(
        message.chat.id,
        message.message_id,
        screen.text,
        screen.replyMarkup,
      );
    }
    return;
  }

  const replyMatch = data.match(/^inbox:reply:(\d+)$/u);
  if (replyMatch) {
    const user = telegramInbox.getUser(Number(replyMatch[1]));
    if (!user) {
      await answerCallback(callback.id, "That user is no longer in the inbox.");
      return;
    }
    await answerCallback(callback.id);
    const prompt = await sendMessage(
      message.chat.id,
      `Reply to ${inboxUserLabel(user)}. Type your response as a reply to this prompt.`,
      {
        force_reply: true,
        selective: true,
        input_field_placeholder: "Type your reply",
      },
    );
    pendingInboxReplies.set(message.chat.id, {
      userId: user.userId,
      promptMessageId: prompt.message_id,
    });
    return;
  }

  await answerCallback(
    callback.id,
    "That inbox button is no longer available.",
  );
}

async function handleMessage(
  message: TelegramMessage,
  updateId: number,
): Promise<void> {
  const text = message.text?.trim();
  const messageUrls = extractTelegramMessageUrls({
    text: message.text,
    entities: message.entities,
    caption: message.caption,
    captionEntities: message.caption_entities,
    includeCaption:
      !message.video && !(message.document && isVideoFile(message.document)),
  });
  const userId = message.from?.id;
  const replyState = pendingInboxReplies.get(message.chat.id);
  if (
    replyState &&
    isOwnerInboxChat(message.chat.type, message.chat.id) &&
    message.reply_to_message?.message_id === replyState.promptMessageId
  ) {
    pendingInboxReplies.delete(message.chat.id);
    const targetUser = telegramInbox.getUser(replyState.userId);
    if (!text || !targetUser) {
      await sendMessage(
        message.chat.id,
        "That reply could not be sent. Open the user's messages and try again.",
      );
      return;
    }
    try {
      await sendMessage(targetUser.chatId, text);
      await sendMessage(
        message.chat.id,
        `Reply sent to ${inboxUserLabel(targetUser)}.`,
      );
    } catch {
      await sendMessage(
        message.chat.id,
        "Telegram could not deliver that reply. The user may have blocked the bot.",
      );
    }
    return;
  }

  if (text === TELEGRAM_BOT_MENU_BUTTONS.openInbox) {
    if (!isOwnerInboxChat(message.chat.type, message.chat.id)) {
      await sendMessage(
        message.chat.id,
        "The owner inbox is available only in the configured private chat.",
      );
      return;
    }
    await sendMessage(
      message.chat.id,
      inboxHomeText(),
      inboxHomeKeyboard(telegramInbox),
    );
    return;
  }

  const commandText = telegramBotMenuCommand(text) ?? text;
  const configuredOwnerChatId = parseRestartNotificationChatId(
    process.env["TELEGRAM_RESTART_NOTIFICATION_CHAT_ID"],
  );
  const isIntroCommand = /^\/(?:start|help)(?:@\w+)?(?:\s|$)/iu.test(
    commandText ?? "",
  );
  if (
    message.chat.type === "private" &&
    userId != null &&
    configuredOwnerChatId != null &&
    message.chat.id !== configuredOwnerChatId &&
    !isIntroCommand
  ) {
    const file =
      message.video ??
      message.document ??
      message.animation ??
      message.audio ??
      message.voice ??
      message.video_note ??
      message.sticker ??
      message.photo?.at(-1);
    let contentType = "other";
    if (message.video || isVideoFile(message.document)) contentType = "video";
    else if (message.animation) contentType = "animation";
    else if (message.document) contentType = "document";
    else if (message.photo) contentType = "photo";
    else if (message.audio) contentType = "audio";
    else if (message.voice) contentType = "voice";
    else if (message.video_note) contentType = "video note";
    else if (message.sticker) contentType = "sticker";
    else if (message.contact) contentType = "contact";
    else if (message.location || message.venue) contentType = "location";
    else if (message.poll) contentType = "poll";
    else if (message.text) contentType = "text";

    await telegramInbox
      .record({
        updateId,
        userId,
        chatId: message.chat.id,
        firstName: message.from?.first_name ?? "Unknown user",
        ...(message.from?.username ? { username: message.from.username } : {}),
        contentType,
        text: message.text ?? message.caption ?? "",
        ...(file?.file_name ? { fileName: file.file_name } : {}),
        ...(file?.file_size != null ? { fileSize: file.file_size } : {}),
        receivedAt: message.date == null ? Date.now() : message.date * 1_000,
      })
      .catch((error: unknown) => {
        logger.warn(
          { code: errorName(error) },
          "Could not save a message to the owner inbox",
        );
      });
  }

  if (commandText?.startsWith("/start") || commandText?.startsWith("/help")) {
    await sendMessage(
      message.chat.id,
      [
        `Send a video (up to ${videoLimits.maxTelegramUploadSizeLabel}) or public link (up to ${videoLimits.maxInputSizeLabel}), then choose a resolution.`,
        "Use Cancel waiting or Stop active to cancel only your own jobs. Use /results to find saved videos.",
        "When enabled, the bot owner can review private messages and captions. Don’t send sensitive information or content you aren’t authorized to access.",
      ].join("\n"),
      telegramBotMenuKeyboard(
        isOwnerInboxChat(message.chat.type, message.chat.id),
      ),
    );
    return;
  }

  if (commandText?.startsWith("/chatid")) {
    await sendMessage(
      message.chat.id,
      message.chat.type === "private"
        ? `Private chat ID: ${message.chat.id}\nSet this as TELEGRAM_RESTART_NOTIFICATION_CHAT_ID in Railway to enable restart notifications, runtime settings, and the owner-only inbox.`
        : "For privacy, use Chat ID in a private chat with this bot.",
    );
    return;
  }

  if (
    commandText === "/railwayvars" ||
    commandText?.startsWith("/railwayvars@")
  ) {
    const configuredOwnerChatId =
      process.env["TELEGRAM_RESTART_NOTIFICATION_CHAT_ID"];
    if (
      !isAuthorizedRailwayVarsChat(
        message.chat.type,
        message.chat.id,
        configuredOwnerChatId,
      )
    ) {
      const denial =
        message.chat.type !== "private"
          ? "For privacy, Runtime settings is available only in your configured private chat."
          : parseRestartNotificationChatId(configuredOwnerChatId) == null
            ? "For privacy, Runtime settings is locked until the owner chat is configured. Use Chat ID in your private chat, set that value in Railway, then restart the bot."
            : "For privacy, Runtime settings is available only in the configured private chat.";
      await sendMessage(message.chat.id, denial);
      return;
    }

    const cookiesStatus = await getCookiesRuntimeStatus();
    const cookiesStatusMessage =
      cookiesStatus === "loaded"
        ? "yt-dlp cookies: a readable cookie file is loaded."
        : cookiesStatus === "configured-unavailable"
          ? "yt-dlp cookies: configured, but no readable cookie file was found."
          : "yt-dlp cookies: not configured; public downloads only.";
    await sendMessage(
      message.chat.id,
      `${buildRailwayDeploymentChecklist(process.env)}\n\n${cookiesStatusMessage}\n\n${await getBotStateStore().getMonitoringReport()}`,
    );
    return;
  }

  if (/^\/results(?:@\w+)?(?:\s|$)/iu.test(commandText ?? "")) {
    if (userId == null) {
      await sendMessage(
        message.chat.id,
        "I could not identify your Telegram account.",
      );
      return;
    }
    const results = await getBotStateStore().listVideoResults(
      message.chat.id,
      userId,
    );
    if (results.length === 0) {
      await sendMessage(
        message.chat.id,
        `No saved results from the last ${SAVED_VIDEO_RESULT_TTL_MS / 86_400_000} days.`,
      );
      return;
    }
    const lines = results.map(
      (result, index) =>
        `${index + 1}. ${result.fileName} · ${formatBytes(result.fileSize)} · ${new Date(result.createdAt).toLocaleString("en-US", { timeZone: "UTC" })} UTC`,
    );
    await sendMessage(
      message.chat.id,
      `Your recent compressed videos (kept up to 7 days, maximum 10):\n${lines.join("\n")}\n\nTap a button to resend a video, or use /resend <number>.`,
      savedResultsKeyboard(results),
    );
    return;
  }

  const resendMatch = /^\/resend(?:@\w+)?(?:\s+(\d+))?\s*$/iu.exec(
    commandText ?? "",
  );
  if (resendMatch) {
    if (userId == null) {
      await sendMessage(
        message.chat.id,
        "I could not identify your Telegram account.",
      );
      return;
    }
    const index = Number(resendMatch[1]);
    const results = await getBotStateStore().listVideoResults(
      message.chat.id,
      userId,
    );
    const result = Number.isSafeInteger(index) ? results[index - 1] : undefined;
    if (!result) {
      await sendMessage(
        message.chat.id,
        "Choose a saved result number from /results, for example /resend 1.",
      );
      return;
    }
    try {
      await sendSavedVideoResult(message.chat.id, result);
    } catch (error) {
      logger.warn(
        { code: errorName(error), chatId: message.chat.id },
        "Could not resend a saved video result",
      );
      await sendMessage(
        message.chat.id,
        "Telegram could not resend that saved video. Try another result from /results.",
      );
    }
    return;
  }

  if (commandText?.startsWith("/status")) {
    const key = userId == null ? "" : makeSessionKey(message.chat.id, userId);
    const queued = key
      ? compressionQueue.toArray().filter((entry) => entry.pending.key === key)
      : [];
    const prepared = key ? pendingForSession(key) : [];
    const preparing = key ? preparationsForSession(key) : [];
    if (activeJob?.key === key) {
      const waiting =
        queued.length > 0
          ? ` You also have ${queued.length} video(s) queued.`
          : "";
      await sendMessage(message.chat.id, `${activeJob.statusText}${waiting}`);
    } else if (queued.length > 0) {
      await sendMessage(
        message.chat.id,
        `You have ${queued.length} video(s) waiting in the compression queue.`,
      );
    } else if (prepared.length > 0) {
      await sendMessage(
        message.chat.id,
        `You have ${prepared.length} video(s) ready. Use the resolution buttons on the message for the video you want to compress.`,
      );
    } else if (preparing.length > 0) {
      const elapsed = Math.max(
        ...preparing.map((preparation) =>
          Math.round((Date.now() - preparation.startedAt) / 1_000),
        ),
      );
      await sendMessage(
        message.chat.id,
        `${preparing.length} video(s) are being prepared${elapsed ? `; the oldest has taken ${formatDuration(elapsed)}` : ""}. Compression has not started for those videos.`,
      );
    } else {
      await sendMessage(message.chat.id, "No video is waiting or processing.");
    }
    return;
  }

  if (commandText?.startsWith("/cancel")) {
    const key = userId == null ? "" : makeSessionKey(message.chat.id, userId);
    const cancelActive = /^\/cancel(?:@\w+)?\s+active\b/i.test(commandText);
    const cancelWaiting = /^\/cancel(?:@\w+)?\s+waiting\b/i.test(commandText);
    if (cancelActive) {
      if (activeJob?.key === key) {
        activeJob.cancelled = true;
        activeJob.child?.kill("SIGTERM");
        await sendMessage(message.chat.id, "Stopping compression...");
      } else {
        await sendMessage(message.chat.id, "No active compression to stop.");
      }
      return;
    }
    const queued = key
      ? compressionQueue.removeFirst((entry) => entry.pending.key === key)
      : undefined;
    if (queued) {
      await getBotStateStore().removeDurableVideoJob(queued.pending.id);
      updateBotJobState();
      const preparation = preparingVideos.get(queued.pending.id);
      if (preparation) {
        preparation.cancelled = true;
        preparation.abortController?.abort();
        preparation.child?.kill("SIGTERM");
      }
      releaseDuplicateReservation(
        queued.pending.chatId,
        queued.pending.userId,
        queued.pending.sourceFingerprint,
      );
      await removeOwnedInput(queued.pending.filePath);
      await updateVideoStatus(queued.pending, "Queued video cancelled.").catch(
        () => undefined,
      );
      await sendMessage(
        message.chat.id,
        "Your next queued video was cancelled.",
      );
      return;
    }
    const pending = key ? pendingForSession(key)[0] : undefined;
    if (pending) {
      await getBotStateStore().removeDurableVideoJob(pending.id);
      const pendingPreparation = preparingVideos.get(pending.id);
      if (pendingPreparation) {
        pendingPreparation.cancelled = true;
        pendingPreparation.abortController?.abort();
        pendingPreparation.child?.kill("SIGTERM");
      }
      pendingVideos.delete(pending.id);
      updateBotJobState();
      releaseDuplicateReservation(
        pending.chatId,
        pending.userId,
        pending.sourceFingerprint,
      );
      await removeOwnedInput(pending.filePath);
      await updateVideoStatus(
        pending,
        "Video cancelled. Send another video whenever you are ready.",
      ).catch(() => undefined);
      await sendMessage(message.chat.id, "Your waiting video was cancelled.");
      return;
    }
    const preparation = key ? preparationsForSession(key)[0] : undefined;
    if (preparation) {
      preparation.cancelled = true;
      preparation.abortController?.abort();
      preparation.child?.kill("SIGTERM");
      await updateVideoStatus(
        preparation,
        preparation.source !== "upload"
          ? "Cancelling the video download..."
          : "Cancelling upload preparation. Telegram may take a little while to finish the transfer.",
      ).catch(() => undefined);
      await sendMessage(
        message.chat.id,
        preparation.source !== "upload"
          ? "The video download is being cancelled."
          : "Upload preparation will be cancelled when Telegram finishes the transfer.",
      );
      return;
    }
    if (cancelWaiting) {
      await sendMessage(
        message.chat.id,
        "You do not have a waiting video to cancel.",
      );
      return;
    }
    if (key && activeJob?.key === key) {
      activeJob.cancelled = true;
      activeJob.child?.kill("SIGTERM");
      await sendMessage(message.chat.id, "Stopping compression...");
      return;
    }
    await sendMessage(
      message.chat.id,
      "You do not have a waiting video to cancel.",
    );
    return;
  }

  if (messageUrls.length > 0) {
    void prepareMessageUrls(message, messageUrls);
    return;
  }

  if (userId != null && text && !text.startsWith("/")) {
    const key = makeSessionKey(message.chat.id, userId);
    const ready = pendingForSession(key);
    const pending =
      ready.find((video) => video.awaitingCustomResolution) ??
      (ready.length === 1 ? ready[0] : undefined);
    if (pending) {
      const resolution = parseCustomResolution(text);
      if (!resolution) {
        await sendMessage(
          message.chat.id,
          "Enter a size like 360p or 640x360. Each dimension must be between 144 and 7680 pixels.",
        );
        return;
      }
      if (!reducesSourceDimensions(pending, resolution)) {
        await sendMessage(
          message.chat.id,
          `That target would not reduce this ${pending.sourceWidth}×${pending.sourceHeight} video. Choose Original ${pending.sourceWidth}×${pending.sourceHeight} to compress without downscaling, or enter a smaller target.`,
        );
        return;
      }
      pending.awaitingCustomResolution = false;
      await beginCompression(pending, resolution);
      return;
    }
    if (ready.length > 1 && parseCustomResolution(text)) {
      void sendMessage(
        message.chat.id,
        "Choose Custom resolution on the message for the video you want to compress, then send the target size.",
      );
      return;
    }
  }

  const file = message.video
    ? message.video
    : isVideoFile(message.document)
      ? message.document
      : undefined;
  if (file) {
    void prepareVideo(message, file).catch((error: unknown) => {
      recordMonitoringError(error, "upload-preparation");
      logger.warn(
        { code: errorName(error), updateType: "video" },
        "Could not handle uploaded video",
      );
      void sendMessage(
        message.chat.id,
        "Telegram couldn't retrieve this upload, so it didn't enter the compression queue. It didn't cancel any other video. Please send it again or try a direct video link.",
        undefined,
        message.message_id,
      ).catch(() => undefined);
    });
    return;
  }

  if (text && !text.startsWith("/")) {
    await sendMessage(
      message.chat.id,
      "Send a video file or paste a public link. Tap Help below for instructions.",
    );
  }
}

async function handleCallback(callback: TelegramCallbackQuery): Promise<void> {
  const message = callback.message;
  if (!message || !callback.data) {
    await answerCallback(callback.id);
    return;
  }
  if (callback.data.startsWith("inbox:")) {
    await handleInboxCallback(callback);
    return;
  }
  const resendMatch = /^resend:([A-Za-z0-9_-]{1,80})$/u.exec(callback.data);
  if (resendMatch) {
    const result = await getBotStateStore()
      .listVideoResults(message.chat.id, callback.from.id)
      .then((results) => results.find((entry) => entry.id === resendMatch[1]));
    if (!result) {
      await answerCallback(
        callback.id,
        "That saved video is no longer available.",
      );
      return;
    }
    await answerCallback(callback.id, "Sending your saved video.");
    try {
      await sendSavedVideoResult(message.chat.id, result);
    } catch (error) {
      logger.warn(
        { code: errorName(error), chatId: message.chat.id },
        "Could not resend a saved video from its button",
      );
      await sendMessage(
        message.chat.id,
        "Telegram could not resend that saved video. Try another result from /results.",
      );
    }
    return;
  }
  const key = makeSessionKey(message.chat.id, callback.from.id);
  const pending = [...pendingVideos.values()].find(
    (video) =>
      video.key === key && video.statusMessageIds.includes(message.message_id),
  );
  const nextExpiry = pending
    ? getNextPendingVideoExpiry(
        pending.expiresAt,
        Date.now(),
        PENDING_TTL_MS,
        Boolean(activeJob || compressionQueue.size > 0),
      )
    : null;
  if (!pending || nextExpiry == null) {
    if (pending) {
      await getBotStateStore().removeDurableVideoJob(pending.id);
      pendingVideos.delete(pending.id);
      updateBotJobState();
      await removeOwnedInput(pending.filePath);
    }
    await answerCallback(callback.id, "This video selection expired.");
    return;
  }
  pending.expiresAt = nextExpiry;

  const choice = callback.data.replace("resolution:", "");
  if (choice === "cancel") {
    await getBotStateStore().removeDurableVideoJob(pending.id);
    const preparation = preparingVideos.get(pending.id);
    if (preparation) {
      preparation.cancelled = true;
      preparation.abortController?.abort();
    }
    pendingVideos.delete(pending.id);
    updateBotJobState();
    releaseDuplicateReservation(
      pending.chatId,
      pending.userId,
      pending.sourceFingerprint,
    );
    await answerCallback(callback.id, "Video cancelled.");
    await updateVideoStatus(
      pending,
      "Video cancelled. Send another video whenever you are ready.",
    ).catch(() => undefined);
    await removeOwnedInput(pending.filePath);
    return;
  }
  if (choice === "custom") {
    pending.awaitingCustomResolution = true;
    await answerCallback(callback.id);
    await updateVideoStatus(
      pending,
      `Enter a target below ${pending.sourceWidth}×${pending.sourceHeight}, using NNNp or widthxheight format (for example, 960p or 1280x720). The aspect ratio is preserved; upscaling is rejected.`,
      {
        inline_keyboard: [
          [
            {
              text: `Original ${pending.sourceWidth}×${pending.sourceHeight}`,
              callback_data: "resolution:same",
            },
            { text: "Cancel", callback_data: "resolution:cancel" },
          ],
        ],
      },
    );
    return;
  }

  const resolution =
    choice === SAME_RESOLUTION_CHOICE
      ? getSameResolutionResolution(pending.sourceWidth, pending.sourceHeight)
      : findResolution(choice);
  if (!resolution) {
    await answerCallback(callback.id, "That resolution is not available.");
    return;
  }
  if (
    choice !== SAME_RESOLUTION_CHOICE &&
    !reducesSourceDimensions(pending, resolution)
  ) {
    await answerCallback(
      callback.id,
      `Choose a resolution below ${pending.sourceWidth}×${pending.sourceHeight}.`,
    );
    return;
  }

  const queued = Boolean(activeJob || compressionQueue.size > 0);
  await answerCallback(
    callback.id,
    queued
      ? `Added ${resolution.label} video to the queue.`
      : `Starting ${resolution.label} compression.`,
  );
  await beginCompression(pending, resolution);
}

async function beginCompression(
  pending: PendingVideo,
  resolution: VideoResolution,
): Promise<void> {
  if (stopping) return;
  if (activeJob || compressionStartInProgress) {
    if (!compressionQueue.enqueue({ pending, resolution })) {
      await updateVideoStatus(
        pending,
        "The compression queue is full. Your video is still ready; try again when a queued video finishes.",
        resolutionKeyboard(pending.sourceWidth, pending.sourceHeight),
      ).catch(() => undefined);
      return;
    }
    try {
      await saveDurableVideoJob(pending, "queued", resolution);
    } catch (error) {
      compressionQueue.removeFirst((entry) => entry.pending.id === pending.id);
      throw error;
    }
    pendingVideos.delete(pending.id);
    updateBotJobState();
    await updateVideoStatus(
      pending,
      `Added to the compression queue at position ${compressionQueue.size + 1}. Your ${resolution.label} video will start after the current job.`,
    ).catch(() => undefined);
    return;
  }

  compressionStartInProgress = true;
  try {
    await saveDurableVideoJob(pending, "active", resolution);
  } catch (error) {
    compressionStartInProgress = false;
    throw error;
  }
  if (stopping) {
    compressionStartInProgress = false;
    return;
  }
  pendingVideos.delete(pending.id);
  updateBotJobState();
  const job: ActiveJob = {
    videoId: pending.id,
    key: pending.key,
    chatId: pending.chatId,
    inputPath: pending.filePath,
    cancelled: false,
    child: null,
    abortController: new AbortController(),
    resolution: resolution.label,
    sourceBytes: pending.fileSize,
    statusText: `Starting ${resolution.label} compression. Original size: ${formatBytes(pending.fileSize)}. Measuring encoding speed for the countdown.`,
    attempt: 1,
    totalAttempts: resolution.preserveSourceDimensions
      ? SAME_RESOLUTION_COMPRESSION_CRF_LEVELS.length
      : COMPRESSION_CRF_LEVELS.length,
    progressPercent: 0,
    etaDeadlineAt: null,
    attemptStartedAt: Date.now(),
  };
  activeJob = job;
  compressionStartInProgress = false;
  updateBotJobState();
  await updateVideoStatus(pending, job.statusText).catch(() => undefined);

  const task = runCompressionJob(job, pending, resolution);
  activeJobTask = task;
  void task
    .catch((error: unknown) => {
      logger.error(
        { code: errorName(error), chatId: job.chatId },
        "Unexpected error while finalizing a compression job",
      );
    })
    .finally(() => {
      if (activeJobTask === task) activeJobTask = null;
    });
}

function startNextQueuedCompression(): void {
  if (activeJob || compressionStartInProgress || stopping) return;
  const next = compressionQueue.dequeue();
  if (!next) return;
  const task = beginCompression(next.pending, next.resolution)
    .catch((error: unknown) => {
      reportStateStoreFailure(error, "queued job start");
      if (!stopping && compressionQueue.enqueue(next)) {
        updateBotJobState();
        const retryTimer = setTimeout(
          startNextQueuedCompression,
          BOT_STATE_HEARTBEAT_INTERVAL_MS,
        );
        retryTimer.unref();
      }
    })
    .finally(() => {
      if (compressionStartTask === task) compressionStartTask = null;
    });
  compressionStartTask = task;
}

async function runCompressionJob(
  job: ActiveJob,
  pending: PendingVideo,
  resolution: VideoResolution,
): Promise<void> {
  let inputPath: string | null = null;
  let retainInputForRetry = false;
  let jobOutcome: "completed" | "failed" | "cancelled" = "failed";
  const outputDirectory = path.join(JOBS_DIR, pending.id);
  const outputPath = path.join(
    outputDirectory,
    compressedVideoFileName(pending.fileName),
  );
  job.outputDirectory = outputDirectory;
  try {
    await mkdir(outputDirectory, { recursive: true });
    inputPath = pending.filePath;
    const sourceStat = await stat(inputPath).catch(() => null);
    if (!sourceStat?.isFile()) {
      throw new VideoProcessingError(
        "Telegram could not access the uploaded video. Please send it again.",
        "invalid_video",
      );
    }
    if (sourceStat.size > videoLimits.maxInputBytes) {
      throw new VideoProcessingError(
        `This video exceeds the ${videoLimits.maxInputSizeLabel} processing limit.`,
        "input_too_large",
      );
    }

    await updateVideoStatus(pending, job.statusText).catch(() => undefined);

    let lastUpdatePercent = 0;
    let lastMessageAt = Date.now();
    const result = await compressVideo({
      inputPath,
      outputPath,
      checkpointDirectory: outputDirectory,
      resolution,
      onVideoInfo: (info: VideoInfo) => {
        job.attempt = 1;
        job.attemptStartedAt = Date.now();
        job.progressPercent = 0;
        job.etaDeadlineAt = null;
        job.statusText = `Original size ${formatBytes(job.sourceBytes)} · compressing ${resolution.label} for a ${formatDuration(info.durationSeconds)} video. Measuring encoding speed; the estimate appears after 5% progress and at least 1 minute.`;
        updateBotJobState();
        void updateVideoStatus(pending, job.statusText);
      },
      onProcess: (child) => {
        job.child = child;
        if (job.cancelled && child) child.kill("SIGTERM");
      },
      isCancelled: () => job.cancelled,
      onProgress: (progress: CompressionProgress) => {
        if (job.cancelled) return;
        const now = Date.now();
        if (progress.attempt !== job.attempt) {
          job.attempt = progress.attempt;
          job.attemptStartedAt = now;
          job.progressPercent = 0;
          job.etaDeadlineAt = null;
          lastUpdatePercent = 0;
        }
        job.progressPercent = Math.min(99, Math.floor(progress.fraction * 100));
        const attemptElapsedSeconds = (now - job.attemptStartedAt) / 1_000;
        const remainingSeconds = estimateRemainingSeconds(
          progress.fraction,
          attemptElapsedSeconds,
        );
        job.etaDeadlineAt =
          remainingSeconds == null ? null : now + remainingSeconds * 1_000;
        job.statusText = describeCompressionStatus(job);
        if (
          (job.progressPercent > lastUpdatePercent &&
            now - lastMessageAt >= 1_000) ||
          now - lastMessageAt >= 15_000
        ) {
          lastUpdatePercent = job.progressPercent;
          lastMessageAt = now;
          updateBotJobState();
          void updateVideoStatus(pending, job.statusText);
        }
      },
    });

    if (job.cancelled) {
      throw new VideoProcessingError("Compression was cancelled.", "cancelled");
    }

    job.progressPercent = 100;
    job.etaDeadlineAt = Date.now();
    const completionDetails = [
      `Compression complete (${result.width}×${result.height}); original ${formatBytes(pending.fileSize)} · compressed ${formatBytes(result.outputBytes)}.`,
      result.removedSceneSeconds
        ? `Removed ${result.removedSceneSeconds.toFixed(1)} seconds of frozen/blank scenes.`
        : null,
      "Sending the video to Telegram...",
    ]
      .filter(Boolean)
      .join(" ");
    job.statusText = `${describeCompressionStatus(job)} ${completionDetails}`;
    updateBotJobState();
    await updateVideoStatus(pending, job.statusText);

    const sentMessage = await telegramCall<TelegramMessage>(
      "sendVideo",
      {
        chat_id: pending.chatId,
        video: pathToFileURL(result.outputPath).href,
        reply_to_message_id: pending.sourceMessageId,
        allow_sending_without_reply: true,
        duration: Math.max(1, Math.round(result.durationSeconds)),
        width: result.width,
        height: result.height,
        caption: buildCompressionResultCaption(
          `Compressed to ${result.width}×${result.height} · original ${formatBytes(pending.fileSize)} → ${formatBytes(result.outputBytes)}`,
          path.basename(result.outputPath),
          pending.sourceUrl,
          result.removedSceneSeconds,
        ),
        supports_streaming: true,
      },
      LONG_TELEGRAM_FILE_TIMEOUT_MS,
      job.abortController.signal,
    );

    const resultFingerprint =
      pending.sourceFingerprint ?? fingerprintVideoSource(pending.id);
    let savedResultId: string | undefined;
    if (sentMessage.video?.file_id) {
      try {
        const savedResult = await getBotStateStore().saveVideoResult({
          chatId: pending.chatId,
          userId: pending.userId,
          fileId: sentMessage.video.file_id,
          fileName: path.basename(result.outputPath),
          fileSize: result.outputBytes,
          sourceFingerprint: resultFingerprint,
          createdAt: Date.now(),
        });
        savedResultId = savedResult.id;
        await getBotStateStore().completeDuplicate(savedResult);
      } catch (error) {
        logger.error(
          { code: errorName(error), chatId: pending.chatId },
          "Video was sent, but its saved-result metadata could not be stored",
        );
        releaseDuplicateReservation(
          pending.chatId,
          pending.userId,
          pending.sourceFingerprint,
        );
        await sendMessage(
          pending.chatId,
          "The video was sent, but I could not save it for /results or duplicate detection.",
        ).catch(() => undefined);
      }
    } else {
      logger.error(
        { chatId: pending.chatId },
        "Telegram sent a video without returning a reusable file ID",
      );
      releaseDuplicateReservation(
        pending.chatId,
        pending.userId,
        pending.sourceFingerprint,
      );
      await sendMessage(
        pending.chatId,
        "The video was sent, but Telegram did not provide a reusable file ID, so I could not save it for /results.",
      ).catch(() => undefined);
    }

    await finishVideoStatus(pending, savedResultId);
    jobOutcome = "completed";
  } catch (error) {
    recordMonitoringError(error, "compression");
    logger.warn(
      { code: errorName(error), chatId: job.chatId },
      "Video compression job failed",
    );
    if (stopping) {
      retainInputForRetry = true;
    } else if (!job.cancelled && isRetryableResolutionError(error)) {
      const smallerPresets = getSmallerPresetResolutions(
        pending.sourceWidth,
        pending.sourceHeight,
        resolution,
      );
      pending.awaitingCustomResolution = false;
      pending.expiresAt = Date.now() + PENDING_TTL_MS;
      await saveDurableVideoJob(pending, "ready");
      pendingVideos.set(pending.id, pending);
      updateBotJobState();
      retainInputForRetry = true;

      const sourceNote = pending.sourceUrl
        ? pending.sourceUrl.length <= 3_000
          ? ` Source link: ${pending.sourceUrl}`
          : " The source link is in your original message."
        : " The original remains in your earlier message.";
      const message =
        error.code === "output_not_smaller"
          ? smallerPresets.length === 0
            ? `No smaller file could be made at ${resolution.label}. Try a custom size below ${pending.sourceWidth}×${pending.sourceHeight}.${sourceNote}`
            : `That target couldn't make this video smaller at high quality. Choose one of the lower resolutions or enter a custom size.`
          : `That output is still above Telegram's size limit. Choose a lower resolution or custom size to try again.${smallerPresets.length === 0 ? sourceNote : ""}`;
      const keyboard = resolutionKeyboard(
        pending.sourceWidth,
        pending.sourceHeight,
        resolution.label,
        resolution,
      );
      await updateVideoStatus(pending, message, keyboard);
    } else {
      jobOutcome = job.cancelled ? "cancelled" : "failed";
      releaseDuplicateReservation(
        pending.chatId,
        pending.userId,
        pending.sourceFingerprint,
      );
      const userMessage =
        error instanceof VideoProcessingError
          ? error.message
          : "The video could not be processed. Please try again.";
      await updateVideoStatus(
        pending,
        job.cancelled ? "Compression cancelled." : userMessage,
      ).catch(() => undefined);
    }
  } finally {
    if (!stopping) {
      await rm(outputDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      if (inputPath && !retainInputForRetry) await removeOwnedInput(inputPath);
      if (!retainInputForRetry) {
        await getBotStateStore()
          .removeDurableVideoJob(pending.id)
          .catch((error: unknown) =>
            reportStateStoreFailure(error, "durable job removal"),
          );
      }
    }
    if (activeJob === job) {
      activeJob = null;
      if (botStateStore && !stopping) {
        await botStateStore
          .recordJobFinished(jobOutcome)
          .catch((error: unknown) => {
            reportStateStoreFailure(error, "job completion");
          });
      }
      updateBotJobState();
      if (!stopping) startNextQueuedCompression();
    }
  }
}

async function handleUpdate(update: TelegramUpdate): Promise<void> {
  if (update.message) {
    await handleMessage(update.message, update.update_id);
  } else if (update.callback_query) {
    await handleCallback(update.callback_query);
  }
}

export async function handleTelegramWebhookUpdate(
  value: unknown,
): Promise<void> {
  if (!isTelegramUpdate(value)) {
    throw new InvalidTelegramWebhookUpdateError();
  }
  if (!getTelegramWebhookConfig() || !botStateStore || stopping) {
    throw new Error("Telegram webhook processing is not enabled.");
  }

  const task = webhookProcessingQueue.then(async () => {
    const service = getBotStateStore();
    if (await service.isUpdateProcessed(value.update_id)) return;
    const updateType = value.message?.video
      ? "video"
      : value.message?.document
        ? "document"
        : value.message?.text
          ? "text"
          : value.callback_query
            ? "callback"
            : "other";
    await service.recordUpdate(updateType);
    await handleUpdate(value);
    await service.markUpdateProcessed(value.update_id);
  });
  webhookProcessingQueue = task.catch(() => undefined);
  await task;
}

function startLocalBotApi(
  onFailure: (failure: CriticalChildFailure) => void,
): ChildProcess {
  const child = spawn(
    "telegram-bot-api",
    [
      "--local",
      `--http-port=${localApiPort}`,
      "--http-ip-address=127.0.0.1",
      `--dir=${BOT_API_DATA_DIR}`,
      `--temp-dir=${BOT_API_TEMP_DIR}`,
      "--verbosity=1",
    ],
    {
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: process.env["HOME"] ?? tmpdir(),
        TMPDIR: process.env["TMPDIR"] ?? tmpdir(),
        TELEGRAM_API_ID: process.env["TELEGRAM_API_ID"] ?? "",
        TELEGRAM_API_HASH: process.env["TELEGRAM_API_HASH"] ?? "",
        NIX_SSL_CERT_FILE:
          process.env["NIX_SSL_CERT_FILE"] ??
          process.env["SSL_CERT_FILE"] ??
          "/etc/ssl/certs/ca-certificates.crt",
        SSL_CERT_FILE:
          process.env["SSL_CERT_FILE"] ??
          process.env["NIX_SSL_CERT_FILE"] ??
          "/etc/ssl/certs/ca-certificates.crt",
        SSL_CERT_DIR: process.env["SSL_CERT_DIR"] ?? "/etc/ssl/certs",
      },
      stdio: "ignore",
    },
  );

  watchCriticalChildProcessFailure(child, () => stopping, onFailure);
  return child;
}

async function waitForLocalApi(
  child: ChildProcess,
  timeoutMs = 90_000,
): Promise<TelegramUser> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        "Telegram's local Bot API server stopped during startup.",
      );
    }
    try {
      return await telegramCall<TelegramUser>("getMe", {}, 10_000);
    } catch (error) {
      if (
        error instanceof TelegramApiError &&
        error.apiCode >= 400 &&
        error.apiCode < 500 &&
        error.apiCode !== 429
      ) {
        throw error;
      }
      lastError = error;
      await wait(1_500);
    }
  }
  throw new Error(
    `Telegram's local Bot API server did not become ready (${errorName(lastError)}).`,
  );
}

async function pollUpdates(signal: AbortSignal): Promise<void> {
  let offset = await getBotStateStore().getPollingOffset();
  while (!stopping) {
    try {
      const updates = await telegramCall<TelegramUpdate[]>(
        "getUpdates",
        {
          offset,
          timeout: 25,
          allowed_updates: ["message", "callback_query"],
        },
        40_000,
        signal,
      );

      await clearExpiredPendingVideos();
      for (const update of updates) {
        if (stopping) return;
        const updateType = update.message?.video
          ? "video"
          : update.message?.document
            ? "document"
            : update.message?.text
              ? "text"
              : update.callback_query
                ? "callback"
                : "other";
        logger.info(
          { updateId: update.update_id, updateType },
          "Telegram update received",
        );
        try {
          if (await getBotStateStore().isUpdateProcessed(update.update_id)) {
            offset = Math.max(offset, update.update_id + 1);
            await getBotStateStore().setPollingOffset(offset);
            continue;
          }
          await getBotStateStore().recordUpdate(updateType);
          await handleUpdate(update);
          await getBotStateStore().markUpdateProcessed(update.update_id);
          offset = Math.max(offset, update.update_id + 1);
          await getBotStateStore().setPollingOffset(offset);
        } catch (error) {
          recordMonitoringError(error, "update-handler");
          logger.warn(
            {
              code: errorName(error),
              updateId: update.update_id,
              updateType,
            },
            "Could not handle Telegram update",
          );
          if (update.message) {
            await sendMessage(
              update.message.chat.id,
              "I couldn't handle that request. Please try again.",
              undefined,
              update.message.message_id,
            ).catch(() => undefined);
          } else if (update.callback_query) {
            await answerCallback(
              update.callback_query.id,
              "That action failed. Please try again.",
            ).catch(() => undefined);
          }
          break;
        }
      }
    } catch (error) {
      if (stopping) return;
      recordMonitoringError(error, "polling");
      logger.warn(
        { code: errorName(error) },
        "Telegram update polling failed; retrying",
      );
      await wait(2_000);
    }
  }
}

export async function startTelegramVideoBot(
  onLocalApiFailure: (failure: CriticalChildFailure) => void,
): Promise<() => Promise<void>> {
  const token = process.env["TELEGRAM_BOT_TOKEN"];
  const apiId = process.env["TELEGRAM_API_ID"];
  const apiHash = process.env["TELEGRAM_API_HASH"];
  const webhookConfig = getTelegramWebhookConfig();
  if (!token || !apiId || !apiHash) {
    throw new Error(
      "TELEGRAM_BOT_TOKEN, TELEGRAM_API_ID, and TELEGRAM_API_HASH are required.",
    );
  }
  localApiPort = parseLocalBotApiPort(process.env["TELEGRAM_LOCAL_API_PORT"]);
  botToken = token;
  stopping = false;
  stoppingTask = null;
  botStateStore = new LocalBotStateStore(BOT_DATA_DIR);
  workerLeaseOwner = randomUUID();
  try {
    await Promise.all([
      mkdir(BOT_API_DATA_DIR, { recursive: true }),
      mkdir(BOT_API_TEMP_DIR, { recursive: true }),
      mkdir(JOBS_DIR, { recursive: true }),
    ]);
    await botStateStore.initialize();
    if (!(await botStateStore.acquireWorkerLease(workerLeaseOwner))) {
      throw new Error(
        "Another instance is already polling this Telegram bot token.",
      );
    }
    await botStateStore.startMonitoring();
  } catch (error) {
    if (workerLeaseOwner) {
      await botStateStore
        .releaseWorkerLease(workerLeaseOwner)
        .catch(() => undefined);
      workerLeaseOwner = "";
    }
    botStateStore = null;
    throw error;
  }
  await telegramInbox.load().catch((error: unknown) => {
    logger.warn(
      { code: errorName(error) },
      "Could not load the saved owner inbox; continuing with an empty inbox",
    );
  });
  await restoreDurableVideoJobs();
  await cleanupOrphanedJobFiles();
  startJobArtifactCleanup();

  try {
    localApiProcess = startLocalBotApi(onLocalApiFailure);
    const bot = await waitForLocalApi(localApiProcess);
    const webhook = await telegramCall<{ url: string }>("getWebhookInfo");
    if (webhookConfig) {
      await telegramCall("setWebhook", {
        url: webhookConfig.url,
        secret_token: webhookConfig.secret,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: false,
      });
    } else if (webhook.url) {
      throw new Error(
        "This Telegram bot already has a webhook configured. Set TELEGRAM_WEBHOOK_URL to use it or remove it before using long polling.",
      );
    }
    // Keep typed slash-command handlers for compatibility while using buttons
    // as the bot's visible primary menu.
    await telegramCall("setMyCommands", { commands: [] });
    await telegramCall("setMyDescription", {
      description:
        "Compress videos from uploads, direct links, or supported public video pages. When enabled, the owner can review recent private messages and reply; media files are not copied into the inbox.",
    });
    await telegramCall("setMyShortDescription", {
      short_description: "Compress videos to your chosen resolution.",
    });
    await resumeRestoredVideoJobs();
    await getBotStateStore().setHealth("healthy");
    botStateHeartbeatTimer = setInterval(() => {
      if (!botStateStore) return;
      const store = botStateStore;
      const ownerId = workerLeaseOwner;
      void Promise.all([
        store.touchHeartbeat(),
        store.renewWorkerLease(ownerId),
      ])
        .then(([, renewed]) => {
          if (renewed) return;
          onLocalApiFailure({
            type: "error",
            error: new Error("The local Telegram worker lock was lost."),
          });
        })
        .catch((error: unknown) => {
          reportStateStoreFailure(error, "heartbeat or worker-lock renewal");
          onLocalApiFailure({
            type: "error",
            error: new Error(
              "The local Telegram worker lock could not be renewed.",
            ),
          });
        });
    }, BOT_STATE_HEARTBEAT_INTERVAL_MS);
    botStateHeartbeatTimer.unref();

    logger.info(
      {
        username: bot.username ?? "configured bot",
        localApiPort,
      },
      "Telegram video compressor is ready",
    );
    if (!webhookConfig) {
      pollingAbortController = new AbortController();
      const task = pollUpdates(pollingAbortController.signal);
      pollingTask = task;
      void task
        .catch((error: unknown) => {
          if (stopping) return;
          logger.fatal(
            { code: errorName(error) },
            "Telegram long polling stopped unexpectedly",
          );
          onLocalApiFailure({
            type: "error",
            error: new Error("Telegram long polling stopped unexpectedly."),
          });
        })
        .finally(() => {
          if (pollingTask === task) pollingTask = null;
        });
    }

    const configuredNotificationChatId =
      process.env["TELEGRAM_RESTART_NOTIFICATION_CHAT_ID"];
    const notificationChatId = parseRestartNotificationChatId(
      configuredNotificationChatId,
    );
    if (configuredNotificationChatId?.trim() && notificationChatId == null) {
      logger.warn(
        "TELEGRAM_RESTART_NOTIFICATION_CHAT_ID must be a positive private chat ID; startup notification is disabled",
      );
    } else if (notificationChatId != null) {
      void sendMessage(
        notificationChatId,
        "The bot restarted successfully. Use the buttons to check status or open the owner inbox.",
        ownerInboxKeyboard(),
      ).catch((error: unknown) => {
        logger.warn(
          { code: errorName(error) },
          "Could not send the startup notification",
        );
      });
    }

    return stopTelegramVideoBot;
  } catch (error) {
    recordMonitoringError(error, "startup");
    await stopTelegramVideoBot();
    throw error;
  }
}

export function stopTelegramVideoBot(): Promise<void> {
  if (stoppingTask) return stoppingTask;
  stopping = true;
  if (jobArtifactCleanupTimer) {
    clearInterval(jobArtifactCleanupTimer);
    jobArtifactCleanupTimer = null;
  }
  if (botStateHeartbeatTimer) {
    clearInterval(botStateHeartbeatTimer);
    botStateHeartbeatTimer = null;
  }
  pollingAbortController?.abort();
  if (activeJob) {
    activeJob.cancelled = true;
    activeJob.abortController.abort();
    activeJob.child?.kill("SIGTERM");
  }
  for (const preparation of preparingVideos.values()) {
    preparation.cancelled = true;
    preparation.abortController?.abort();
    preparation.child?.kill("SIGTERM");
  }
  pendingVideos.clear();
  compressionQueue.clear();
  recoveredActiveJob = null;
  updateBotJobState();
  const apiProcess = localApiProcess;
  apiProcess?.kill("SIGTERM");
  const service = botStateStore;
  const webhookTask = webhookProcessingQueue;
  const apiCloseTask = apiProcess
    ? new Promise<void>((resolve) => {
        if (apiProcess.exitCode !== null || apiProcess.signalCode !== null) {
          resolve();
        } else {
          apiProcess.once("close", () => resolve());
        }
      })
    : Promise.resolve();

  stoppingTask = (async () => {
    const deadline = Date.now() + 45_000;
    let workStopped = false;
    while (Date.now() < deadline) {
      const apiClosed = await Promise.race([
        apiCloseTask.then(() => true),
        wait(100).then(() => false),
      ]);
      const webhookClosed = await Promise.race([
        webhookTask.then(() => true),
        wait(100).then(() => false),
      ]);
      if (
        !activeJobTask &&
        !compressionStartTask &&
        !pollingTask &&
        preparingVideos.size === 0 &&
        apiClosed &&
        webhookClosed
      ) {
        workStopped = true;
        break;
      }
    }

    if (service) {
      await service.setHealth("stopping").catch((error: unknown) => {
        reportStateStoreFailure(error, "shutdown");
      });
      if (workStopped && workerLeaseOwner) {
        await service
          .releaseWorkerLease(workerLeaseOwner)
          .catch((error: unknown) =>
            reportStateStoreFailure(error, "worker lease release"),
          );
      } else if (workerLeaseOwner) {
        logger.warn(
          "Bot shutdown did not confirm all workers stopped; the local worker lock remains until this process exits",
        );
      }
    }
    botStateStore = null;
    workerLeaseOwner = "";
    pollingAbortController = null;
    pollingTask = null;
    compressionStartTask = null;
    compressionStartInProgress = false;
    localApiProcess = null;
    botToken = "";
  })();
  return stoppingTask;
}
