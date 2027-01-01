import assert from "node:assert/strict";
import test from "node:test";
import { isApplicationReady, setApplicationReady } from "./readiness.ts";

test("reports application readiness from the application lifecycle", () => {
  setApplicationReady(true);
  assert.equal(isApplicationReady(), true);
  setApplicationReady(false);
  assert.equal(isApplicationReady(), false);
});
