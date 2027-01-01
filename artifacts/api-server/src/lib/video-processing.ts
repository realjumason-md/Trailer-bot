import { createHash, randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { isAbsolute } from "node:path";
import {
  buildSceneRemovalFilters,
  createSceneRemovalPlan,
  detectSceneIntervals,
  SceneCleaningCancelledError,
  type SceneRemovalPlan,
} from "./scene-cleaning.ts";
import {
  MAX_TELEGRAM_OUTPUT_BYTES,
  MAX_VIDEO_INPUT_BYTES,
  MAX_TELEGRAM_UPLOAD_INPUT_BYTES,
  TELEGRAM_UPLOAD_INPUT_LIMIT_LABEL,
  VIDEO_INPUT_LIMIT_LABEL,
} from "./video-limits.ts";
import {
  DEFAULT_COMPRESSION_CRF_LEVELS,
  parseCrfLevels,
  parseVideoEncodingPreset,
} from "./video-quality-config.ts";

const MAX_COMPRESSION_DURATION_MS = 12 * 60 * 60 * 1_000;
const MAX_PROBE_DURATION_MS = 5 * 60 * 1_000;
const FORCE_KILL_GRACE_MS = 5_000;

export type VideoResolution = {
  label: string;
  maxWidth: number;
  maxHeight: number;
  shortSide?: number;
  preserveSourceDimensions?: boolean;
};

export const SAME_RESOLUTION_CHOICE = "same";

export function getSameResolutionResolution(
  sourceWidth: number,
  sourceHeight: number,
): VideoResolution {
  return {
    label: "Same resolution",
    maxWidth: sourceWidth,
    maxHeight: sourceHeight,
    preserveSourceDimensions: true,
  };
}

export const PRESET_RESOLUTIONS: VideoResolution[] = [
  { label: "2160p / 4K", maxWidth: 7680, maxHeight: 2160, shortSide: 2160 },
  { label: "1440p", maxWidth: 7680, maxHeight: 1440, shortSide: 1440 },
  { label: "1080p", maxWidth: 7680, maxHeight: 1080, shortSide: 1080 },
  { label: "960p", maxWidth: 7680, maxHeight: 960, shortSide: 960 },
  { label: "720p", maxWidth: 7680, maxHeight: 720, shortSide: 720 },
  { label: "640p", maxWidth: 7680, maxHeight: 640, shortSide: 640 },
  { label: "480p", maxWidth: 7680, maxHeight: 480, shortSide: 480 },
  { label: "360p", maxWidth: 7680, maxHeight: 360, shortSide: 360 },
  { label: "320p", maxWidth: 7680, maxHeight: 320, shortSide: 320 },
  { label: "240p", maxWidth: 7680, maxHeight: 240, shortSide: 240 },
  { label: "144p", maxWidth: 7680, maxHeight: 144, shortSide: 144 },
];

export type VideoInfo = {
  width: number;
  height: number;
  durationSeconds: number;
};

export const COMPRESSION_CRF_LEVELS = parseCrfLevels(
  process.env["VIDEO_COMPRESSION_CRF_LEVELS"],
  DEFAULT_COMPRESSION_CRF_LEVELS,
);
export const SAME_RESOLUTION_COMPRESSION_CRF_LEVELS = parseCrfLevels(
  process.env["VIDEO_SAME_RESOLUTION_CRF_LEVELS"],
  COMPRESSION_CRF_LEVELS,
);
export const VIDEO_ENCODING_PRESET = parseVideoEncodingPreset(
  process.env["VIDEO_ENCODING_PRESET"],
);

export function isTelegramOutputWithinLimit(outputBytes: number): boolean {
  return (
    Number.isSafeInteger(outputBytes) &&
    outputBytes >= 0 &&
    outputBytes <= MAX_TELEGRAM_OUTPUT_BYTES
  );
}

const MIN_ETA_PROGRESS_FRACTION = 0.05;
const MIN_ETA_ELAPSED_SECONDS = 60;

export function estimateRemainingSeconds(
  progressFraction: number,
  elapsedSeconds: number,
): number | null {
  if (
    !Number.isFinite(progressFraction) ||
    !Number.isFinite(elapsedSeconds) ||
    progressFraction < MIN_ETA_PROGRESS_FRACTION ||
    progressFraction > 1 ||
    elapsedSeconds < MIN_ETA_ELAPSED_SECONDS
  ) {
    return null;
  }
  return Math.max(
    0,
    Math.ceil(elapsedSeconds * ((1 - progressFraction) / progressFraction)),
  );
}

export type CompressionResult = {
  outputPath: string;
  width: number;
  height: number;
  durationSeconds: number;
  outputBytes: number;
  removedSceneSeconds?: number;
};

export type CompressionProgress = {
  attempt: number;
  totalAttempts: number;
  fraction: number;
  videoSeconds: number;
  durationSeconds: number;
};

export class VideoProcessingError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid_video"
      | "input_too_large"
      | "output_too_large"
      | "output_not_smaller"
      | "cancelled"
      | "timeout"
      | "processing_failed",
  ) {
    super(message);
    this.name = "VideoProcessingError";
  }
}

export function isRetryableResolutionError(
  error: unknown,
): error is VideoProcessingError {
  return (
    error instanceof VideoProcessingError &&
    (error.code === "output_not_smaller" || error.code === "output_too_large")
  );
}

type ProcessResult = {
  stdout: string;
};

function runProcess(
  command: string,
  args: string[],
  onProcess: (child: ChildProcess) => void,
  onProgress?: (seconds: number) => void,
  timeoutMs = MAX_PROBE_DURATION_MS,
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    onProcess(child);

    let stdout = "";
    let stderrTail = "";
    let progressBuffer = "";
    let timedOut = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    const clearTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    };
    const settleTimeout = (): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(
        new VideoProcessingError(
          "Video processing took too long. Try a shorter video or lower resolution.",
          "timeout",
        ),
      );
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (!onProgress) {
        stdout += chunk;
        return;
      }

      progressBuffer += chunk;
      const lines = progressBuffer.split("\n");
      progressBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const microseconds = Number(line.slice("out_time_us=".length));
          if (Number.isFinite(microseconds)) {
            onProgress(microseconds / 1_000_000);
          }
        } else if (line.startsWith("out_time_ms=")) {
          const microseconds = Number(line.slice("out_time_ms=".length));
          if (Number.isFinite(microseconds)) {
            onProgress(microseconds / 1_000_000);
          }
        }
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-2_000);
    });

    timeoutTimer = setTimeout(
      () => {
        timedOut = true;
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          child.kill("SIGKILL");
          settleTimeout();
        }, FORCE_KILL_GRACE_MS);
      },
      Math.max(1, Math.ceil(timeoutMs)),
    );

    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(
        new VideoProcessingError(
          "The video processing tool could not start.",
          "processing_failed",
        ),
      );
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (timedOut) {
        reject(
          new VideoProcessingError(
            "Video processing took too long. Try a shorter video or lower resolution.",
            "timeout",
          ),
        );
        return;
      }
      if (code === 0) {
        resolve({ stdout });
        return;
      }
      if (signal === "SIGTERM" || signal === "SIGINT") {
        reject(
          new VideoProcessingError("Compression was cancelled.", "cancelled"),
        );
        return;
      }

      const errorCode = stderrTail.includes("Invalid data found")
        ? "invalid_video"
        : "processing_failed";
      reject(
        new VideoProcessingError(
          errorCode === "invalid_video"
            ? "Telegram could not read this video file."
            : "The video could not be compressed. Try a different file or resolution.",
          errorCode,
        ),
      );
    });
  });
}

type SegmentCheckpoint = {
  version: 1;
  fingerprint: string;
  attempt: number;
  nextSegment: number;
};

const CHECKPOINT_SEGMENT_SECONDS = 60;

async function readSegmentCheckpoint(
  checkpointPath: string,
): Promise<SegmentCheckpoint | null> {
  const contents = await readFile(checkpointPath, "utf8").catch(
    (error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        return null;
      }
      throw error;
    },
  );
  if (!contents) return null;
  try {
    const parsed: unknown = JSON.parse(contents);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("version" in parsed) ||
      parsed.version !== 1 ||
      !("fingerprint" in parsed) ||
      typeof parsed.fingerprint !== "string" ||
      !("attempt" in parsed) ||
      !Number.isSafeInteger(parsed.attempt) ||
      !("nextSegment" in parsed) ||
      !Number.isSafeInteger(parsed.nextSegment)
    ) {
      return null;
    }
    return parsed as SegmentCheckpoint;
  } catch {
    return null;
  }
}

async function writeSegmentCheckpoint(
  checkpointPath: string,
  checkpoint: SegmentCheckpoint,
): Promise<void> {
  const temporaryPath = `${checkpointPath}.${randomUUID()}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(checkpoint), {
    mode: 0o600,
  });
  await rename(temporaryPath, checkpointPath);
}

function getSegmentRanges(durationSeconds: number): Array<{
  start: number;
  end: number;
}> {
  const segments: Array<{ start: number; end: number }> = [];
  for (
    let start = 0;
    start < durationSeconds;
    start += CHECKPOINT_SEGMENT_SECONDS
  ) {
    segments.push({
      start,
      end: Math.min(durationSeconds, start + CHECKPOINT_SEGMENT_SECONDS),
    });
  }
  return segments;
}

async function encodeCheckpointedSegments(options: {
  inputPath: string;
  outputPath: string;
  checkpointDirectory: string;
  sourceSize: number;
  sourceModifiedAt: number;
  sourceInfo: VideoInfo;
  resolution: VideoResolution;
  crfLevels: readonly number[];
  scaleFilter: string;
  audioCodecArgs: string[];
  sceneRemovalPlan: SceneRemovalPlan | null;
  sceneAudioFilter: string | null;
  onProcess: (child: ChildProcess | null) => void;
  onProgress: (progress: CompressionProgress) => void;
  isCancelled?: () => boolean;
  remainingProcessingTime: () => number;
}): Promise<number> {
  const segments = getSegmentRanges(options.sourceInfo.durationSeconds);
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        sourceSize: options.sourceSize,
        sourceModifiedAt: options.sourceModifiedAt,
        inputPath: options.inputPath,
        width: options.sourceInfo.width,
        height: options.sourceInfo.height,
        durationSeconds: options.sourceInfo.durationSeconds,
        resolution: options.resolution,
        crfLevels: options.crfLevels,
        sceneRemovalPlan: options.sceneRemovalPlan,
      }),
    )
    .digest("hex");
  const checkpointPath = path.join(
    options.checkpointDirectory,
    "checkpoint.json",
  );

  await mkdir(options.checkpointDirectory, { recursive: true });
  let checkpoint = await readSegmentCheckpoint(checkpointPath);
  if (
    !checkpoint ||
    checkpoint.fingerprint !== fingerprint ||
    checkpoint.attempt < 0 ||
    checkpoint.attempt >= options.crfLevels.length ||
    checkpoint.nextSegment < 0 ||
    checkpoint.nextSegment > segments.length
  ) {
    await rm(options.checkpointDirectory, { recursive: true, force: true });
    await mkdir(options.checkpointDirectory, { recursive: true });
    checkpoint = {
      version: 1,
      fingerprint,
      attempt: 0,
      nextSegment: 0,
    };
    await writeSegmentCheckpoint(checkpointPath, checkpoint);
  }

  let lastEncodedBytes = 0;
  for (
    let attempt = checkpoint.attempt;
    attempt < options.crfLevels.length;
    attempt += 1
  ) {
    const crf = options.crfLevels[attempt];
    if (crf === undefined) break;
    const attemptDirectory = path.join(
      options.checkpointDirectory,
      `crf-${attempt}`,
    );
    await mkdir(attemptDirectory, { recursive: true });
    let nextSegment: number =
      attempt === checkpoint.attempt ? checkpoint.nextSegment : 0;

    for (let index = 0; index <= nextSegment; index += 1) {
      const completedSegment = path.join(
        attemptDirectory,
        `segment-${String(index).padStart(5, "0")}.mp4`,
      );
      const metadata = await stat(completedSegment).catch(() => null);
      if (!metadata?.isFile() || metadata.size === 0) {
        nextSegment = index;
        break;
      }
      nextSegment = index + 1;
    }
    if (
      nextSegment !== checkpoint.nextSegment ||
      attempt !== checkpoint.attempt
    ) {
      checkpoint = {
        version: 1,
        fingerprint,
        attempt,
        nextSegment,
      };
      await writeSegmentCheckpoint(checkpointPath, checkpoint);
    }

    for (let index: number = nextSegment; index < segments.length; index += 1) {
      if (options.isCancelled?.()) {
        throw new VideoProcessingError(
          "Compression was cancelled.",
          "cancelled",
        );
      }
      const segment = segments[index];
      if (!segment) continue;
      const segmentPath = path.join(
        attemptDirectory,
        `segment-${String(index).padStart(5, "0")}.mp4`,
      );
      const partialSegmentPath = path.join(
        attemptDirectory,
        `segment-${String(index).padStart(5, "0")}.partial.mp4`,
      );
      await unlink(partialSegmentPath).catch(() => undefined);
      const localSceneIntervals =
        options.sceneRemovalPlan?.intervals.flatMap((interval) => {
          const startSeconds = Math.max(interval.startSeconds, segment.start);
          const endSeconds = Math.min(interval.endSeconds, segment.end);
          return endSeconds > startSeconds
            ? [
                {
                  startSeconds: startSeconds - segment.start,
                  endSeconds: endSeconds - segment.start,
                },
              ]
            : [];
        }) ?? [];
      const localSceneFilters =
        localSceneIntervals.length > 0
          ? buildSceneRemovalFilters(localSceneIntervals)
          : null;
      const videoFilter = localSceneFilters
        ? `${options.scaleFilter},${localSceneFilters.video}`
        : options.scaleFilter;
      try {
        await runProcess(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-nostdin",
            "-y",
            "-ss",
            segment.start.toFixed(6),
            "-i",
            options.inputPath,
            "-t",
            (segment.end - segment.start).toFixed(6),
            "-map",
            "0:v:0",
            "-an",
            "-vf",
            videoFilter,
            "-c:v",
            "libx264",
            "-preset",
            VIDEO_ENCODING_PRESET,
            "-crf",
            String(crf),
            "-threads",
            "2",
            "-pix_fmt",
            "yuv420p",
            "-x264-params",
            "open-gop=0",
            "-force_key_frames",
            "0",
            "-movflags",
            "+faststart",
            "-progress",
            "pipe:1",
            "-nostats",
            partialSegmentPath,
          ],
          (child) => options.onProcess(child),
          (seconds) => {
            const videoSeconds = Math.min(
              options.sourceInfo.durationSeconds,
              segment.start + seconds,
            );
            options.onProgress({
              attempt: attempt + 1,
              totalAttempts: options.crfLevels.length,
              fraction: videoSeconds / options.sourceInfo.durationSeconds,
              videoSeconds,
              durationSeconds: options.sourceInfo.durationSeconds,
            });
          },
          options.remainingProcessingTime(),
        );
        await rename(partialSegmentPath, segmentPath);
      } catch (error) {
        await unlink(partialSegmentPath).catch(() => undefined);
        throw error;
      }
      checkpoint = {
        version: 1,
        fingerprint,
        attempt,
        nextSegment: index + 1,
      };
      await writeSegmentCheckpoint(checkpointPath, checkpoint);
    }

    const segmentManifest = path.join(attemptDirectory, "segments.ffconcat");
    const segmentLines = segments.map((_, index) => {
      const segmentPath = path.join(
        attemptDirectory,
        `segment-${String(index).padStart(5, "0")}.mp4`,
      );
      return `file '${segmentPath.replaceAll("'", "'\\''")}'`;
    });
    await writeFile(
      segmentManifest,
      `ffconcat version 1.0\n${segmentLines.join("\n")}\n`,
      { mode: 0o600 },
    );
    await unlink(options.outputPath).catch(() => undefined);
    const activeAudioCodecArgs = options.sceneAudioFilter
      ? ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
      : options.audioCodecArgs;
    const muxOutput = async (audioCodecArgs: string[]): Promise<void> => {
      await unlink(options.outputPath).catch(() => undefined);
      await runProcess(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          segmentManifest,
          "-i",
          options.inputPath,
          "-map",
          "0:v:0",
          "-map",
          "1:a:0?",
          "-c:v",
          "copy",
          ...(options.sceneAudioFilter
            ? ["-af", options.sceneAudioFilter]
            : []),
          ...audioCodecArgs,
          "-movflags",
          "+faststart",
          "-progress",
          "pipe:1",
          "-nostats",
          options.outputPath,
        ],
        (child) => options.onProcess(child),
        (seconds) => {
          options.onProgress({
            attempt: attempt + 1,
            totalAttempts: options.crfLevels.length,
            fraction: Math.min(1, seconds / options.sourceInfo.durationSeconds),
            videoSeconds: Math.min(options.sourceInfo.durationSeconds, seconds),
            durationSeconds: options.sourceInfo.durationSeconds,
          });
        },
        options.remainingProcessingTime(),
      );
    };
    try {
      await muxOutput(activeAudioCodecArgs);
    } catch (error) {
      if (options.sceneAudioFilter || activeAudioCodecArgs[1] !== "copy") {
        throw error;
      }
      await muxOutput(["-c:a", "aac", "-b:a", "192k", "-ac", "2"]);
    }

    lastEncodedBytes = (await stat(options.outputPath)).size;
    if (
      lastEncodedBytes < options.sourceSize &&
      isTelegramOutputWithinLimit(lastEncodedBytes)
    ) {
      return lastEncodedBytes;
    }
    await unlink(options.outputPath).catch(() => undefined);
    if (attempt + 1 < options.crfLevels.length) {
      await rm(attemptDirectory, { recursive: true, force: true });
      checkpoint = {
        version: 1,
        fingerprint,
        attempt: attempt + 1,
        nextSegment: 0,
      };
      await writeSegmentCheckpoint(checkpointPath, checkpoint);
    }
  }

  if (lastEncodedBytes >= options.sourceSize) {
    throw new VideoProcessingError(
      "No smaller compressed file was found at this size. Try a lower resolution or custom size.",
      "output_not_smaller",
    );
  }
  throw new VideoProcessingError(
    "The compressed video is still too large to send through Telegram. Try a lower resolution.",
    "output_too_large",
  );
}

export function parseCustomResolution(input: string): VideoResolution | null {
  const normalized = input.trim().toLowerCase().replaceAll(" ", "");
  const preset = normalized.match(/^(\d{3,4})p$/);
  if (preset) {
    const height = Number(preset[1]);
    if (height < 144 || height > 4320) return null;
    return {
      label: `${height}p`,
      maxWidth: 7680,
      maxHeight: height,
      shortSide: height,
    };
  }

  const dimensions = normalized.match(/^(\d{3,4})[x×](\d{3,4})$/);
  if (!dimensions) return null;

  const width = Number(dimensions[1]);
  const height = Number(dimensions[2]);
  if (width < 144 || height < 144 || width > 7680 || height > 7680) {
    return null;
  }
  return {
    label: `${width}×${height}`,
    maxWidth: width,
    maxHeight: height,
  };
}

async function probeVideo(
  inputPath: string,
  onProcess: (child: ChildProcess) => void,
  timeoutMs = MAX_PROBE_DURATION_MS,
): Promise<VideoInfo> {
  let result: ProcessResult;
  try {
    result = await runProcess(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=width,height:format=duration",
        "-of",
        "json",
        inputPath,
      ],
      onProcess,
      undefined,
      timeoutMs,
    );
  } catch (error) {
    if (error instanceof VideoProcessingError && error.code === "timeout") {
      throw new VideoProcessingError(
        "Video inspection timed out. Try a shorter or different video.",
        "timeout",
      );
    }
    throw error;
  }

  try {
    const parsed = JSON.parse(result.stdout) as {
      streams?: Array<{ width?: number; height?: number }>;
      format?: { duration?: string };
    };
    const stream = parsed.streams?.[0];
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    const durationSeconds = Number(parsed.format?.duration);
    if (
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      width < 2 ||
      height < 2 ||
      !Number.isFinite(durationSeconds) ||
      durationSeconds <= 0
    ) {
      throw new Error("Missing video dimensions or duration");
    }
    return { width, height, durationSeconds };
  } catch {
    throw new VideoProcessingError(
      "This file does not contain a readable video stream.",
      "invalid_video",
    );
  }
}

export async function inspectVideoInfo(
  inputPath: string,
  onProcess: (child: ChildProcess | null) => void = () => undefined,
  timeoutMs = MAX_PROBE_DURATION_MS,
): Promise<VideoInfo> {
  try {
    return await probeVideo(inputPath, (child) => onProcess(child), timeoutMs);
  } finally {
    onProcess(null);
  }
}

export function getOutputDimensions(
  sourceWidth: number,
  sourceHeight: number,
  resolution: VideoResolution,
): { width: number; height: number } {
  const scale =
    resolution.shortSide == null
      ? Math.min(
          1,
          resolution.maxWidth / sourceWidth,
          resolution.maxHeight / sourceHeight,
        )
      : Math.min(1, resolution.shortSide / Math.min(sourceWidth, sourceHeight));
  return {
    width: Math.max(2, Math.floor((sourceWidth * scale) / 2) * 2),
    height: Math.max(2, Math.floor((sourceHeight * scale) / 2) * 2),
  };
}

export function getAvailablePresetResolutions(
  sourceWidth: number,
  sourceHeight: number,
): VideoResolution[] {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth < 2 ||
    sourceHeight < 2
  ) {
    return [];
  }

  return PRESET_RESOLUTIONS.filter((resolution) => {
    const output = getOutputDimensions(sourceWidth, sourceHeight, resolution);
    return output.width < sourceWidth || output.height < sourceHeight;
  });
}

export function getSmallerPresetResolutions(
  sourceWidth: number,
  sourceHeight: number,
  target: VideoResolution,
): VideoResolution[] {
  const targetDimensions = getOutputDimensions(
    sourceWidth,
    sourceHeight,
    target,
  );
  return getAvailablePresetResolutions(sourceWidth, sourceHeight).filter(
    (resolution) => {
      const output = getOutputDimensions(sourceWidth, sourceHeight, resolution);
      return (
        output.width <= targetDimensions.width &&
        output.height <= targetDimensions.height &&
        (output.width < targetDimensions.width ||
          output.height < targetDimensions.height)
      );
    },
  );
}

export async function compressVideo(options: {
  inputPath: string;
  outputPath: string;
  resolution: VideoResolution;
  onProcess: (child: ChildProcess | null) => void;
  onVideoInfo: (info: VideoInfo) => void;
  onProgress: (progress: CompressionProgress) => void;
  isCancelled?: () => boolean;
  maxProcessingTimeMs?: number;
  checkpointDirectory?: string;
}): Promise<CompressionResult> {
  const maxProcessingTimeMs =
    options.maxProcessingTimeMs ?? MAX_COMPRESSION_DURATION_MS;
  if (!Number.isFinite(maxProcessingTimeMs) || maxProcessingTimeMs <= 0) {
    throw new RangeError("The maximum processing time must be positive.");
  }
  const deadlineAt = Date.now() + maxProcessingTimeMs;
  const remainingProcessingTime = (): number => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      throw new VideoProcessingError(
        "Video processing took too long. Try a shorter video or lower resolution.",
        "timeout",
      );
    }
    return remaining;
  };

  const inputPath = options.inputPath;
  if (!isAbsolute(inputPath)) {
    throw new VideoProcessingError(
      "Telegram did not provide a usable local video file.",
      "invalid_video",
    );
  }

  const input = await stat(inputPath).catch(() => null);
  if (!input?.isFile()) {
    throw new VideoProcessingError(
      "Telegram could not access the uploaded video. Please send it again.",
      "invalid_video",
    );
  }
  if (input.size > MAX_VIDEO_INPUT_BYTES) {
    throw new VideoProcessingError(
      `This video exceeds the ${VIDEO_INPUT_LIMIT_LABEL} processing limit.`,
      "input_too_large",
    );
  }

  const info = await inspectVideoInfo(
    inputPath,
    options.onProcess,
    Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
  );
  let sceneRemovalPlan: SceneRemovalPlan | null = null;
  let sceneAudioFilter: string | null = null;
  const sceneCleaningEnabled =
    process.env["ENABLE_SCENE_CLEANING"]?.trim().toLowerCase() === "true";

  if (sceneCleaningEnabled) {
    try {
      const candidates = await detectSceneIntervals({
        inputPath,
        videoDurationSeconds: info.durationSeconds,
        timeoutMs: Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
        onProcess: options.onProcess,
        isCancelled: options.isCancelled,
      });
      const candidatePlan = createSceneRemovalPlan(
        candidates,
        info.durationSeconds,
      );
      if (candidatePlan) {
        const audioProbe = await runProcess(
          "ffprobe",
          [
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "stream=index",
            "-of",
            "csv=p=0",
            inputPath,
          ],
          (child) => options.onProcess(child),
          undefined,
          Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
        );
        sceneRemovalPlan = candidatePlan;
        sceneAudioFilter = audioProbe.stdout.trim()
          ? buildSceneRemovalFilters(candidatePlan.intervals).audio
          : null;
      }
    } catch (error) {
      if (
        options.isCancelled?.() ||
        error instanceof SceneCleaningCancelledError
      ) {
        throw new VideoProcessingError(
          "Compression was cancelled.",
          "cancelled",
        );
      }
      if (Date.now() >= deadlineAt) {
        throw new VideoProcessingError(
          "Video processing took too long. Try a shorter video or lower resolution.",
          "timeout",
        );
      }
      // Detection is optional: any failure leaves the existing encode path intact.
      sceneRemovalPlan = null;
      sceneAudioFilter = null;
    }
  }

  const compressionInfo = sceneRemovalPlan
    ? {
        ...info,
        durationSeconds: info.durationSeconds - sceneRemovalPlan.removedSeconds,
      }
    : info;
  options.onVideoInfo(compressionInfo);
  const dimensions = getOutputDimensions(
    info.width,
    info.height,
    options.resolution,
  );
  const scaleFilter = `scale=${dimensions.width}:${dimensions.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`;
  const crfLevels: readonly number[] = options.resolution
    .preserveSourceDimensions
    ? SAME_RESOLUTION_COMPRESSION_CRF_LEVELS
    : COMPRESSION_CRF_LEVELS;
  const audioCodecArgs = options.resolution.preserveSourceDimensions
    ? ["-c:a", "copy"]
    : ["-c:a", "aac", "-b:a", "128k", "-ac", "2"];
  let outputBytes = 0;

  const encodeAttempts = async (): Promise<number> => {
    if (options.checkpointDirectory) {
      return encodeCheckpointedSegments({
        inputPath,
        outputPath: options.outputPath,
        checkpointDirectory: options.checkpointDirectory,
        sourceSize: input.size,
        sourceModifiedAt: input.mtimeMs,
        sourceInfo: info,
        resolution: options.resolution,
        crfLevels,
        scaleFilter,
        audioCodecArgs,
        sceneRemovalPlan,
        sceneAudioFilter,
        onProcess: options.onProcess,
        onProgress: options.onProgress,
        isCancelled: options.isCancelled,
        remainingProcessingTime,
      });
    }

    const attemptInfo = sceneRemovalPlan ? compressionInfo : info;
    const sceneFilters = sceneRemovalPlan
      ? buildSceneRemovalFilters(sceneRemovalPlan.intervals)
      : null;
    const videoFilter = sceneFilters
      ? `${scaleFilter},${sceneFilters.video}`
      : scaleFilter;
    // Audio must be re-encoded only when its timeline is cut; the default path
    // keeps the existing same-resolution audio-copy behavior.
    const activeAudioCodecArgs = sceneRemovalPlan
      ? ["-c:a", "aac", "-b:a", "192k", "-ac", "2"]
      : audioCodecArgs;
    let encodedBytes = 0;

    for (let attempt = 0; attempt < crfLevels.length; attempt += 1) {
      const crf = crfLevels[attempt];
      await unlink(options.outputPath).catch(() => undefined);

      await runProcess(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-i",
          inputPath,
          "-map",
          "0:v:0",
          "-map",
          "0:a?",
          "-vf",
          videoFilter,
          ...(sceneAudioFilter ? ["-af", sceneAudioFilter] : []),
          "-c:v",
          "libx264",
          "-preset",
          VIDEO_ENCODING_PRESET,
          "-crf",
          String(crf),
          "-threads",
          "2",
          "-pix_fmt",
          "yuv420p",
          ...activeAudioCodecArgs,
          "-movflags",
          "+faststart",
          "-progress",
          "pipe:1",
          "-nostats",
          options.outputPath,
        ],
        (child) => options.onProcess(child),
        (seconds) => {
          const attemptProgress = Math.min(
            1,
            seconds / attemptInfo.durationSeconds,
          );
          options.onProgress({
            attempt: attempt + 1,
            totalAttempts: crfLevels.length,
            fraction: attemptProgress,
            videoSeconds: Math.min(
              attemptInfo.durationSeconds,
              Math.max(0, seconds),
            ),
            durationSeconds: attemptInfo.durationSeconds,
          });
        },
        remainingProcessingTime(),
      );

      encodedBytes = (await stat(options.outputPath)).size;
      if (
        encodedBytes < input.size &&
        isTelegramOutputWithinLimit(encodedBytes)
      ) {
        break;
      }
    }

    if (encodedBytes >= input.size) {
      throw new VideoProcessingError(
        "No smaller compressed file was found at this size. Try a lower resolution or custom size.",
        "output_not_smaller",
      );
    }
    if (!isTelegramOutputWithinLimit(encodedBytes)) {
      throw new VideoProcessingError(
        "The compressed video is still too large to send through Telegram. Try a lower resolution.",
        "output_too_large",
      );
    }
    return encodedBytes;
  };

  try {
    if (sceneRemovalPlan) {
      try {
        outputBytes = await encodeAttempts();
      } catch (error) {
        if (
          error instanceof VideoProcessingError &&
          (error.code === "cancelled" || error.code === "timeout")
        ) {
          throw error;
        }
        if (options.isCancelled?.()) {
          throw new VideoProcessingError(
            "Compression was cancelled.",
            "cancelled",
          );
        }
        if (Date.now() >= deadlineAt) {
          throw new VideoProcessingError(
            "Video processing took too long. Try a shorter video or lower resolution.",
            "timeout",
          );
        }
        // If FFmpeg cannot encode the filtered version, retry the original input.
        sceneRemovalPlan = null;
        sceneAudioFilter = null;
        options.onVideoInfo(info);
        outputBytes = await encodeAttempts();
      }
    } else {
      outputBytes = await encodeAttempts();
    }

    // Telegram may not infer metadata from local file:// uploads; probe the finished MP4.
    let outputInfo: VideoInfo;
    try {
      outputInfo = await probeVideo(
        options.outputPath,
        (child) => options.onProcess(child),
        Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
      );
    } catch (error) {
      if (
        options.isCancelled?.() ||
        (error instanceof VideoProcessingError && error.code === "cancelled")
      ) {
        throw new VideoProcessingError(
          "Compression was cancelled.",
          "cancelled",
        );
      }
      if (!sceneRemovalPlan || Date.now() >= deadlineAt) throw error;
      sceneRemovalPlan = null;
      sceneAudioFilter = null;
      options.onVideoInfo(info);
      outputBytes = await encodeAttempts();
      outputInfo = await probeVideo(
        options.outputPath,
        (child) => options.onProcess(child),
        Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
      );
    }

    // Be stricter than the 3-second floor to absorb timestamp rounding, and
    // fall back to the original if the encoded result somehow crosses the floor.
    if (sceneRemovalPlan && outputInfo.durationSeconds < 3) {
      sceneRemovalPlan = null;
      sceneAudioFilter = null;
      options.onVideoInfo(info);
      outputBytes = await encodeAttempts();
      outputInfo = await probeVideo(
        options.outputPath,
        (child) => options.onProcess(child),
        Math.min(MAX_PROBE_DURATION_MS, remainingProcessingTime()),
      );
    }

    return {
      outputPath: options.outputPath,
      width: outputInfo.width,
      height: outputInfo.height,
      durationSeconds: outputInfo.durationSeconds,
      outputBytes,
      ...(sceneRemovalPlan
        ? { removedSceneSeconds: sceneRemovalPlan.removedSeconds }
        : {}),
    };
  } catch (error) {
    await unlink(options.outputPath).catch(() => undefined);
    if (error instanceof VideoProcessingError) throw error;
    throw new VideoProcessingError(
      "The video could not be compressed. Try a different file or resolution.",
      "processing_failed",
    );
  } finally {
    options.onProcess(null);
  }
}

export const videoLimits = {
  maxInputBytes: MAX_VIDEO_INPUT_BYTES,
  maxInputSizeLabel: VIDEO_INPUT_LIMIT_LABEL,
  maxTelegramUploadBytes: MAX_TELEGRAM_UPLOAD_INPUT_BYTES,
  maxTelegramUploadSizeLabel: TELEGRAM_UPLOAD_INPUT_LIMIT_LABEL,
  maxTelegramOutputBytes: MAX_TELEGRAM_OUTPUT_BYTES,
  maxCompressionDurationMs: MAX_COMPRESSION_DURATION_MS,
};
