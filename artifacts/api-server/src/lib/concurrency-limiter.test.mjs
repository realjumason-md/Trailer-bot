import assert from "node:assert/strict";
import test from "node:test";
import { createConcurrencyLimiter } from "./concurrency-limiter.ts";

test("limits concurrent operations and starts waiting operations in order", async () => {
  const runLimited = createConcurrencyLimiter(2);
  const events = [];
  let active = 0;
  let peakActive = 0;

  await Promise.all(
    [1, 2, 3, 4].map((id) =>
      runLimited(async () => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        events.push(`start-${id}`);
        await new Promise((resolve) => setImmediate(resolve));
        events.push(`end-${id}`);
        active -= 1;
      }),
    ),
  );

  assert.equal(peakActive, 2);
  assert.deepEqual(events, [
    "start-1",
    "start-2",
    "end-1",
    "start-3",
    "end-2",
    "start-4",
    "end-3",
    "end-4",
  ]);
});

test("releases a slot when an operation rejects", async () => {
  const runLimited = createConcurrencyLimiter(1);
  const first = runLimited(async () => {
    throw new Error("failed");
  });
  const second = runLimited(async () => "ready");

  await assert.rejects(first, /failed/u);
  assert.equal(await second, "ready");
});

test("rejects invalid concurrency limits", () => {
  for (const limit of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => createConcurrencyLimiter(limit), RangeError);
  }
});
