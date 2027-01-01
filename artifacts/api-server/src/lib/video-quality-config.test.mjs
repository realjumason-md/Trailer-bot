import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_COMPRESSION_CRF_LEVELS,
  parseCrfLevels,
  parseVideoEncodingPreset,
} from "./video-quality-config.ts";

test("uses the supplied defaults when CRF configuration is empty", () => {
  assert.deepEqual(parseCrfLevels(undefined), DEFAULT_COMPRESSION_CRF_LEVELS);
  assert.deepEqual(parseCrfLevels("  ", [24, 28]), [24, 28]);
});

test("parses an increasing CRF ladder", () => {
  assert.deepEqual(parseCrfLevels("24, 28, 33"), [24, 28, 33]);
});

test("rejects malformed, unordered, or out-of-range CRF ladders", () => {
  for (const value of ["24", "24,24", "28,24", "17,30", "24,41", "x,32"]) {
    assert.throws(() => parseCrfLevels(value), /CRF levels/u);
  }
});

test("defaults to fast and accepts supported x264 presets", () => {
  assert.equal(parseVideoEncodingPreset(undefined), "fast");
  assert.equal(parseVideoEncodingPreset(" faster "), "faster");
  assert.throws(
    () => parseVideoEncodingPreset("not-a-preset"),
    /VIDEO_ENCODING_PRESET/u,
  );
});
