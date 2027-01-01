import { randomUUID } from "node:crypto";
import { open, mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import {
  parseDurableVideoJob,
  type DurableVideoJob,
} from "./persisted-video-job.ts";
import {
  recordVideoSubmission,
  type VideoSubmissionLimitResult,
} from "./video-submission-limits.ts";

export const MAX_SAVED_VIDEO_RESULTS = 10;
export const SAVED_VIDEO_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

const PROCESSED_UPDATE_TTL_MS = 48 * 60 * 60 * 1_000;
const WORKER_LEASE_TTL_MS = 90_000;

export type SavedVideoResult = {
  id: string;
  chatId: number;
  userId: number;
  fileId: string;
  fileName: string;
  fileSize: number;
  sourceFingerprint: string;
  createdAt: number;
};

type DuplicateEntry =
  | { state: "processing"; createdAt: number }
  | { state: "completed"; createdAt: number; result: SavedVideoResult };

export type DuplicateReservation =
  { reserved: true } | { reserved: false; entry: DuplicateEntry | null };

type BotState = {
  version: 1;
  results: Record<string, SavedVideoResult[]>;
  duplicates: Record<string, DuplicateEntry>;
  submissions: Record<string, number[]>;
  durableJobs: Record<string, string>;
  nextJobOrder: number;
  pollingOffset: number;
  processedUpdates: Record<string, number>;
  metrics: Record<string, string>;
};

function emptyState(): BotState {
  return {
    version: 1,
    results: {},
    duplicates: {},
    submissions: {},
    durableJobs: {},
    nextJobOrder: 0,
    pollingOffset: 0,
    processedUpdates: {},
    metrics: {},
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isSavedVideoResult(value: unknown): value is SavedVideoResult {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    Number.isSafeInteger(value.chatId) &&
    Number.isSafeInteger(value.userId) &&
    typeof value.fileId === "string" &&
    typeof value.fileName === "string" &&
    typeof value.fileSize === "number" &&
    Number.isFinite(value.fileSize) &&
    typeof value.sourceFingerprint === "string" &&
    Number.isSafeInteger(value.createdAt)
  );
}

function parseDuplicateEntry(value: unknown): DuplicateEntry | null {
  if (!isRecord(value) || !Number.isSafeInteger(value.createdAt)) return null;
  if (value.state === "processing") {
    return { state: "processing", createdAt: Number(value.createdAt) };
  }
  if (value.state === "completed" && isSavedVideoResult(value.result)) {
    return {
      state: "completed",
      createdAt: Number(value.createdAt),
      result: value.result,
    };
  }
  return null;
}

function duplicateKey(
  chatId: number,
  userId: number,
  fingerprint: string,
): string {
  return `${chatId}:${userId}:${fingerprint}`;
}

export function selectRetainedVideoResults(
  existing: SavedVideoResult[],
  newest: SavedVideoResult,
  now = Date.now(),
): { retained: SavedVideoResult[]; evicted: SavedVideoResult[] } {
  const valid = existing.filter(
    (result) =>
      isSavedVideoResult(result) &&
      result.createdAt > now - SAVED_VIDEO_RESULT_TTL_MS,
  );
  const retained = [newest, ...valid]
    .filter(
      (result, index, all) =>
        all.findIndex((candidate) => candidate.id === result.id) === index,
    )
    .slice(0, MAX_SAVED_VIDEO_RESULTS);
  const retainedIds = new Set(retained.map((result) => result.id));
  return {
    retained,
    evicted: [...existing, newest].filter(
      (result) => !retainedIds.has(result.id),
    ),
  };
}

function parseState(contents: string): BotState {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error("The local bot state file contains invalid JSON.");
  }
  if (!isRecord(value) || value.version !== 1) {
    throw new Error("The local bot state file has an unsupported format.");
  }

  const state = emptyState();
  if (isRecord(value.results)) {
    for (const [userId, entries] of Object.entries(value.results)) {
      if (Array.isArray(entries)) {
        state.results[userId] = entries.filter(isSavedVideoResult);
      }
    }
  }
  if (isRecord(value.duplicates)) {
    for (const [key, entry] of Object.entries(value.duplicates)) {
      const parsed = parseDuplicateEntry(entry);
      if (parsed) state.duplicates[key] = parsed;
    }
  }
  if (isRecord(value.submissions)) {
    for (const [userId, entries] of Object.entries(value.submissions)) {
      if (Array.isArray(entries)) {
        state.submissions[userId] = entries.filter(
          (entry): entry is number =>
            Number.isSafeInteger(entry) && Number(entry) >= 0,
        );
      }
    }
  }
  if (isRecord(value.durableJobs)) {
    for (const [id, job] of Object.entries(value.durableJobs)) {
      if (typeof job === "string") state.durableJobs[id] = job;
    }
  }
  if (
    Number.isSafeInteger(value.nextJobOrder) &&
    Number(value.nextJobOrder) >= 0
  ) {
    state.nextJobOrder = Number(value.nextJobOrder);
  }
  if (
    Number.isSafeInteger(value.pollingOffset) &&
    Number(value.pollingOffset) >= 0
  ) {
    state.pollingOffset = Number(value.pollingOffset);
  }
  if (isRecord(value.processedUpdates)) {
    for (const [id, timestamp] of Object.entries(value.processedUpdates)) {
      if (Number.isSafeInteger(timestamp) && Number(timestamp) >= 0) {
        state.processedUpdates[id] = Number(timestamp);
      }
    }
  }
  if (isRecord(value.metrics)) {
    for (const [key, metric] of Object.entries(value.metrics)) {
      if (typeof metric === "string") state.metrics[key] = metric;
    }
  }
  return state;
}

function nowIso(timestamp: number): string {
  return Number.isSafeInteger(timestamp) && timestamp > 0
    ? new Date(timestamp).toISOString()
    : "never";
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = seconds % 60;
  return [
    ...(days ? [`${days}d`] : []),
    ...(hours || days ? [`${hours}h`] : []),
    ...(minutes || hours || days ? [`${minutes}m`] : []),
    `${remainingSeconds}s`,
  ].join(" ");
}

export class LocalBotStateStore {
  readonly #directory: string;
  readonly #statePath: string;
  readonly #lockPath: string;
  #state: BotState | null = null;
  #operationQueue: Promise<void> = Promise.resolve();

  constructor(dataDirectory: string) {
    this.#directory = dataDirectory;
    this.#statePath = path.join(dataDirectory, "bot-state.json");
    this.#lockPath = path.join(dataDirectory, "bot-worker.lock");
  }

  async initialize(): Promise<void> {
    await mkdir(this.#directory, { recursive: true });
    let contents: string;
    try {
      contents = await readFile(this.#statePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.#state = emptyState();
        await this.#persist(this.#state);
        return;
      }
      throw error;
    }
    this.#state = parseState(contents);
  }

  async acquireWorkerLease(ownerId: string): Promise<boolean> {
    await this.#requireState();
    try {
      const lock = await open(this.#lockPath, "wx", 0o600);
      try {
        await lock.writeFile(
          JSON.stringify({ ownerId, pid: process.pid, createdAt: Date.now() }),
        );
      } finally {
        await lock.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const existing = await readFile(this.#lockPath, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    const lockInfo = await stat(this.#lockPath).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    let lockOwner = "";
    try {
      const lockData: unknown = JSON.parse(existing);
      if (isRecord(lockData) && typeof lockData.ownerId === "string") {
        lockOwner = lockData.ownerId;
      }
    } catch {
      // A malformed lock may be mid-write; only an old one is considered stale.
    }
    if (
      !lockInfo ||
      Date.now() - lockInfo.mtimeMs < WORKER_LEASE_TTL_MS ||
      (lockOwner.length > 0 && lockOwner === ownerId)
    ) {
      return false;
    }
    await unlink(this.#lockPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    try {
      const lock = await open(this.#lockPath, "wx", 0o600);
      try {
        await lock.writeFile(
          JSON.stringify({ ownerId, pid: process.pid, createdAt: Date.now() }),
        );
      } finally {
        await lock.close();
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  async releaseWorkerLease(ownerId: string): Promise<void> {
    const contents = await readFile(this.#lockPath, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      },
    );
    try {
      const value: unknown = JSON.parse(contents);
      if (isRecord(value) && value.ownerId === ownerId) {
        await unlink(this.#lockPath);
      }
    } catch {
      // Do not remove a lock that cannot be verified as ours.
    }
  }

  async renewWorkerLease(ownerId: string): Promise<boolean> {
    const lock = await open(this.#lockPath, "r").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (!lock) return false;
    try {
      const contents = await lock.readFile("utf8");
      let value: unknown;
      try {
        value = JSON.parse(contents);
      } catch {
        return false;
      }
      if (!isRecord(value) || value.ownerId !== ownerId) return false;
      const now = new Date();
      await lock.utimes(now, now);
      return true;
    } finally {
      await lock.close();
    }
  }

  async saveDurableVideoJob(
    job: Omit<DurableVideoJob, "order">,
  ): Promise<DurableVideoJob> {
    return this.#update((state) => {
      const existing = parseDurableVideoJob(state.durableJobs[job.id] ?? "");
      const order = existing?.order ?? ++state.nextJobOrder;
      const durableJob: DurableVideoJob = { ...job, order };
      state.durableJobs[job.id] = JSON.stringify(durableJob);
      return durableJob;
    });
  }

  async listDurableVideoJobs(): Promise<DurableVideoJob[]> {
    return this.#update((state) => {
      const jobs: DurableVideoJob[] = [];
      for (const [id, value] of Object.entries(state.durableJobs)) {
        const job = parseDurableVideoJob(value);
        if (!job || job.id !== id) {
          delete state.durableJobs[id];
          continue;
        }
        jobs.push(job);
      }
      return jobs.sort((left, right) => left.order - right.order);
    });
  }

  async removeDurableVideoJob(id: string): Promise<void> {
    await this.#update((state) => {
      delete state.durableJobs[id];
    });
  }

  async markDurableJobStatusFallbackSent(
    id: string,
    statusMessageId: number,
    statusMessageIds: number[],
  ): Promise<void> {
    await this.#update((state) => {
      const job = parseDurableVideoJob(state.durableJobs[id] ?? "");
      if (!job) {
        delete state.durableJobs[id];
        return;
      }
      job.pending.statusFallbackSent = true;
      job.pending.statusMessageId = statusMessageId;
      job.pending.statusMessageIds = statusMessageIds;
      state.durableJobs[id] = JSON.stringify(job);
    });
  }

  async recordVideoSubmission(
    userId: number,
  ): Promise<VideoSubmissionLimitResult> {
    return this.#update((state) => {
      const submissions = new Map(
        Object.entries(state.submissions).map(([key, timestamps]) => [
          Number(key),
          timestamps,
        ]),
      );
      const result = recordVideoSubmission(submissions, userId);
      state.submissions = Object.fromEntries(
        [...submissions].map(([id, timestamps]) => [String(id), timestamps]),
      );
      return result;
    });
  }

  async reserveDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string,
  ): Promise<DuplicateReservation> {
    return this.#update((state) => {
      const key = duplicateKey(chatId, userId, fingerprint);
      const now = Date.now();
      for (const [candidateKey, entry] of Object.entries(state.duplicates)) {
        if (entry.createdAt <= now - SAVED_VIDEO_RESULT_TTL_MS) {
          delete state.duplicates[candidateKey];
        }
      }
      const existing = state.duplicates[key];
      if (existing) return { reserved: false, entry: existing };
      const entry: DuplicateEntry = { state: "processing", createdAt: now };
      state.duplicates[key] = entry;
      return { reserved: true };
    });
  }

  async completeDuplicate(result: SavedVideoResult): Promise<void> {
    await this.#update((state) => {
      state.duplicates[
        duplicateKey(result.chatId, result.userId, result.sourceFingerprint)
      ] = {
        state: "completed",
        createdAt: result.createdAt,
        result,
      };
    });
  }

  async releaseDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string | undefined,
  ): Promise<void> {
    if (!fingerprint) return;
    await this.#update((state) => {
      delete state.duplicates[duplicateKey(chatId, userId, fingerprint)];
    });
  }

  async saveVideoResult(
    result: Omit<SavedVideoResult, "id">,
  ): Promise<SavedVideoResult> {
    return this.#update((state) => {
      const saved: SavedVideoResult = { ...result, id: randomUUID() };
      const key = String(saved.userId);
      const existing = state.results[key] ?? [];
      const { retained, evicted } = selectRetainedVideoResults(existing, saved);
      state.results[key] = retained;
      for (const previous of evicted) {
        if (previous.sourceFingerprint !== saved.sourceFingerprint) {
          delete state.duplicates[
            duplicateKey(
              previous.chatId,
              previous.userId,
              previous.sourceFingerprint,
            )
          ];
        }
      }
      return saved;
    });
  }

  async listVideoResults(
    chatId: number,
    userId: number,
  ): Promise<SavedVideoResult[]> {
    return this.#update((state) => {
      const key = String(userId);
      const existing = state.results[key] ?? [];
      const valid = existing
        .filter(
          (result) => result.createdAt > Date.now() - SAVED_VIDEO_RESULT_TTL_MS,
        )
        .slice(0, MAX_SAVED_VIDEO_RESULTS);
      state.results[key] = valid;
      return valid.filter((result) => result.chatId === chatId);
    });
  }

  async getPollingOffset(): Promise<number> {
    return this.#read((state) => state.pollingOffset);
  }

  async setPollingOffset(offset: number): Promise<void> {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError(
        "Telegram polling offset must be a non-negative integer.",
      );
    }
    await this.#update((state) => {
      state.pollingOffset = offset;
    });
  }

  async isUpdateProcessed(updateId: number): Promise<boolean> {
    return this.#read((state) => {
      const createdAt = state.processedUpdates[String(updateId)];
      return (
        createdAt !== undefined &&
        createdAt > Date.now() - PROCESSED_UPDATE_TTL_MS
      );
    });
  }

  async markUpdateProcessed(updateId: number): Promise<void> {
    await this.#update((state) => {
      const now = Date.now();
      for (const [id, timestamp] of Object.entries(state.processedUpdates)) {
        if (timestamp <= now - PROCESSED_UPDATE_TTL_MS) {
          delete state.processedUpdates[id];
        }
      }
      state.processedUpdates[String(updateId)] = now;
    });
  }

  async startMonitoring(): Promise<void> {
    await this.#update((state) => {
      const now = Date.now();
      state.metrics = {
        ...state.metrics,
        startedAt: String(now),
        heartbeatAt: String(now),
        health: "starting",
        activeJobId: "",
        activeProgress: "0",
        queueLength: "0",
        preparingCount: "0",
        readyCount: "0",
        restartCount: String(Number(state.metrics.restartCount ?? 0) + 1),
      };
    });
  }

  async setHealth(health: "starting" | "healthy" | "stopping"): Promise<void> {
    await this.#update((state) => {
      state.metrics.health = health;
      state.metrics.heartbeatAt = String(Date.now());
    });
  }

  async recordUpdate(updateType: string): Promise<void> {
    await this.#update((state) => {
      incrementMetric(state, "updatesReceived");
      incrementMetric(state, `updates:${updateType}`);
      state.metrics.heartbeatAt = String(Date.now());
    });
  }

  async setJobState(
    queueLength: number,
    activeJobId = "",
    progress = 0,
    preparingCount = 0,
    readyCount = 0,
  ): Promise<void> {
    await this.#update((state) => {
      Object.assign(state.metrics, {
        queueLength: String(queueLength),
        preparingCount: String(preparingCount),
        readyCount: String(readyCount),
        activeJobId,
        activeProgress: String(
          Math.max(0, Math.min(100, Math.floor(progress))),
        ),
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordJobFinished(
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<void> {
    await this.#update((state) => {
      const counter = `jobs${outcome[0]?.toUpperCase()}${outcome.slice(1)}`;
      incrementMetric(state, counter);
      Object.assign(state.metrics, {
        activeJobId: "",
        activeProgress: "0",
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordError(code: string, source: string): Promise<void> {
    await this.#update((state) => {
      incrementMetric(state, "errors");
      Object.assign(state.metrics, {
        lastErrorCode: code.slice(0, 80),
        lastErrorSource: source.slice(0, 40),
        lastErrorAt: String(Date.now()),
        heartbeatAt: String(Date.now()),
      });
    });
  }

  async recordDuplicate(): Promise<void> {
    await this.#update((state) => incrementMetric(state, "duplicatesSkipped"));
  }

  async getMonitoringReport(): Promise<string> {
    return this.#read((state) => {
      const metrics = state.metrics;
      const startedAt = Number(metrics.startedAt);
      const heartbeatAt = Number(metrics.heartbeatAt);
      const activeJobId = metrics.activeJobId || "";
      const errorAt = Number(metrics.lastErrorAt);
      const uptimeSeconds = Number.isSafeInteger(startedAt)
        ? Math.max(0, Math.floor((Date.now() - startedAt) / 1_000))
        : 0;
      return [
        "Local bot monitor",
        "State: persistent local file",
        `Bot health: ${metrics.health ?? "unknown"}`,
        `Process uptime: ${formatUptime(uptimeSeconds)}`,
        `Restarts: ${metrics.restartCount ?? "0"}`,
        `Telegram updates: ${metrics.updatesReceived ?? "0"}`,
        `Jobs completed / failed / cancelled: ${metrics.jobsCompleted ?? "0"} / ${metrics.jobsFailed ?? "0"} / ${metrics.jobsCancelled ?? "0"}`,
        `Duplicate submissions skipped: ${metrics.duplicatesSkipped ?? "0"}`,
        `Queue length: ${metrics.queueLength ?? "0"}`,
        `Preparing / ready videos: ${metrics.preparingCount ?? "0"} / ${metrics.readyCount ?? "0"}`,
        `Active job: ${activeJobId ? `${activeJobId.slice(0, 8)} · ${metrics.activeProgress ?? "0"}%` : "none"}`,
        `Recorded errors: ${metrics.errors ?? "0"}`,
        `Last heartbeat: ${nowIso(heartbeatAt)}`,
        `Last error: ${metrics.lastErrorCode ? `${metrics.lastErrorCode} (${metrics.lastErrorSource ?? "unknown"} · ${nowIso(errorAt)})` : "none"}`,
      ].join("\n");
    });
  }

  async touchHeartbeat(): Promise<void> {
    await this.#update((state) => {
      state.metrics.heartbeatAt = String(Date.now());
    });
  }

  async clearInProgressDuplicates(
    retainedReservations: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    await this.#update((state) => {
      for (const [key, entry] of Object.entries(state.duplicates)) {
        if (entry.state === "processing" && !retainedReservations.has(key)) {
          delete state.duplicates[key];
        }
      }
    });
  }

  async #requireState(): Promise<BotState> {
    if (!this.#state) {
      throw new Error("Local bot state store has not been initialized.");
    }
    return this.#state;
  }

  async #read<T>(read: (state: BotState) => T): Promise<T> {
    return this.#serialize(async () => read(await this.#requireState()));
  }

  async #update<T>(update: (state: BotState) => T): Promise<T> {
    return this.#serialize(async () => {
      const current = await this.#requireState();
      const next = structuredClone(current);
      const result = update(next);
      await this.#persist(next);
      this.#state = next;
      return result;
    });
  }

  async #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#operationQueue.then(operation);
    this.#operationQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async #persist(state: BotState): Promise<void> {
    const tempPath = `${this.#statePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await open(tempPath, "wx", 0o600).then(async (file) => {
        try {
          await file.writeFile(JSON.stringify(state));
          await file.sync();
        } finally {
          await file.close();
        }
      });
      await rename(tempPath, this.#statePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }
}

function incrementMetric(state: BotState, name: string): void {
  state.metrics[name] = String(Number(state.metrics[name] ?? 0) + 1);
}
