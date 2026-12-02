import assert from "node:assert/strict";
import test from "node:test";
import { parseLocalBotApiPort, parseServerPort } from "./server-port.ts";

test("accepts a valid server port", () => {
  assert.equal(parseServerPort("8080"), 8080);
  assert.equal(parseServerPort(" 443 "), 443);
});

test("rejects missing, fractional, and out-of-range ports", () => {
  for (const value of [undefined, "", "1.5", "0", "65536", "port"]) {
    assert.throws(() => parseServerPort(value), /PORT must be an integer/u);
  }
});

test("uses a valid default and accepts local Bot API ports", () => {
  assert.equal(parseLocalBotApiPort(undefined), 18081);
  assert.equal(parseLocalBotApiPort("18081"), 18081);
  assert.equal(parseLocalBotApiPort(" 65535 "), 65535);
});

test("rejects invalid local Bot API ports", () => {
  for (const value of ["", "1023", "65536", "18081.5", "port"]) {
    assert.throws(
      () => parseLocalBotApiPort(value),
      /TELEGRAM_LOCAL_API_PORT must be an integer between 1024 and 65535/u,
    );
  }
});
