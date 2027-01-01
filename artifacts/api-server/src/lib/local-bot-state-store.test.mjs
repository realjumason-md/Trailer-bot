import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  formatUptime,
  LocalBotStateStore,
  MAX_SAVED_VIDEO_RESULTS,
  SAVED_VIDEO_RESULT_TTL_MS,
  selectRetainedVideoResults,
} from "./local-bot-state-store.ts";
import { MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR } from "./video-submission-limits.ts";

function result(id, createdAt, chatId = 10, userId = 20) {
  return {
    id,
    chatId,
    userId,
    fileId: `telegram-${id}`,
    fileName: `${id}.mp4`,
    fileSize: 100,
    sourceFingerprint: `source-${id}`,
    createdAt,
  };
}

async function withStore(run) {
  const directory = await mkdtemp(path.join(tmpdir(), "bot-state-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("keeps only the ten newest unexpired Telegram result references", () => {
  const now = 10 * SAVED_VIDEO_RESULT_TTL_MS;
  const existing = Array.from({ length: MAX_SAVED_VIDEO_RESULTS }, (_, index) =>
    result(`old-${index}`, now - index - 1),
  );
  const selected = selectRetainedVideoResults(
    existing,
    result("new", now),
    now,
  );

  assert.equal(selected.retained.length, MAX_SAVED_VIDEO_RESULTS);
  assert.equal(selected.retained[0]?.id, "new");
  assert.equal(selected.evicted.length, 1);
  assert.equal(selected.evicted[0]?.id, "old-9");
});

test("persists Telegram result references and duplicate detection across restarts", async () => {
  await withStore(async (directory) => {
    const first = new LocalBotStateStore(directory);
    await first.initialize();
    const { id: _ignoredId, ...resultInput } = result("new", Date.now());
    const saved = await first.saveVideoResult({
      ...resultInput,
    });
    await first.completeDuplicate(saved);

    const restarted = new LocalBotStateStore(directory);
    await restarted.initialize();
    assert.deepEqual(await restarted.listVideoResults(10, 20), [saved]);
    assert.deepEqual(
      await restarted.reserveDuplicate(10, 20, saved.sourceFingerprint),
      {
        reserved: false,
        entry: {
          state: "completed",
          createdAt: saved.createdAt,
          result: saved,
        },
      },
    );
    assert.deepEqual(await restarted.listVideoResults(11, 20), []);
  });
});

test("persists rolling rate limits and prevents a second worker using the same volume", async () => {
  await withStore(async (directory) => {
    const first = new LocalBotStateStore(directory);
    await first.initialize();
    for (
      let index = 0;
      index < MAX_VIDEO_SUBMISSIONS_PER_USER_PER_HOUR;
      index++
    ) {
      assert.equal((await first.recordVideoSubmission(20)).allowed, true);
    }

    const restarted = new LocalBotStateStore(directory);
    await restarted.initialize();
    const limit = await restarted.recordVideoSubmission(20);
    assert.equal(limit.allowed, false);
    if (!limit.allowed) {
      assert.equal(limit.limit, "hour");
      assert.ok(limit.retryAfterMs > 0 && limit.retryAfterMs <= 3_600_000);
    }
    assert.equal(await first.acquireWorkerLease("first"), true);
    assert.equal(await first.renewWorkerLease("first"), true);
    assert.equal(await restarted.renewWorkerLease("second"), false);
    assert.equal(await restarted.acquireWorkerLease("second"), false);
    await first.releaseWorkerLease("first");
    assert.equal(await restarted.acquireWorkerLease("second"), true);
    await restarted.releaseWorkerLease("second");
  });
});

test("persists durable jobs and Telegram update checkpoints", async () => {
  await withStore(async (directory) => {
    const first = new LocalBotStateStore(directory);
    await first.initialize();
    const job = await first.saveDurableVideoJob({
      id: "job-1",
      state: "ready",
      pending: {
        id: "job-1",
        key: "10:20",
        userId: 20,
        chatId: 10,
        sourceMessageId: 30,
        fileSize: 100,
        fileName: "source.mp4",
        filePath: path.join(directory, "source.mp4"),
        statusMessageId: 31,
        statusMessageIds: [31],
        statusFallbackSent: true,
        expiresAt: Date.now() + 60_000,
        sourceWidth: 640,
        sourceHeight: 480,
      },
    });
    await first.setPollingOffset(42);
    await first.markUpdateProcessed(41);

    const restarted = new LocalBotStateStore(directory);
    await restarted.initialize();
    assert.deepEqual(await restarted.listDurableVideoJobs(), [job]);
    assert.equal(await restarted.getPollingOffset(), 42);
    assert.equal(await restarted.isUpdateProcessed(41), true);
  });
});

test("formats uptime without showing empty higher-order units", () => {
  assert.equal(formatUptime(59), "59s");
  assert.equal(formatUptime(3_661), "1h 1m 1s");
  assert.equal(formatUptime(90_061), "1d 1h 1m 1s");
});
