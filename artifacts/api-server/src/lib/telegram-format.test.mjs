import assert from "node:assert/strict";
import test from "node:test";
import {
  formatBytes,
  formatCountdown,
  formatDuration,
} from "./telegram-format.ts";

test("formats file sizes with the bot's existing decimal units", () => {
  assert.equal(formatBytes(1_500_000), "1.5 MB");
  assert.equal(formatBytes(1_500_000_000), "1.50 GB");
});

test("formats durations as compact hours, minutes, and seconds", () => {
  assert.equal(formatDuration(3_661), "1h 1m");
  assert.equal(formatDuration(120), "2m");
  assert.equal(formatDuration(9), "9s");
  assert.equal(formatDuration(-1), "0s");
});

test("formats countdowns as zero-padded clock values", () => {
  assert.equal(formatCountdown(3_661), "01:01:01");
  assert.equal(formatCountdown(9.1), "00:00:10");
  assert.equal(formatCountdown(-1), "00:00:00");
});
