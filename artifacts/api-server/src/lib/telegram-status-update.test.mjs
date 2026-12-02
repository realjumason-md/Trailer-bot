import assert from "node:assert/strict";
import test from "node:test";

import { queueTelegramStatusUpdate } from "./telegram-status-update.ts";

function makeState() {
  return {
    chatId: 123,
    sourceMessageId: 456,
    statusMessageId: 789,
  };
}

test("edits the existing status message when Telegram accepts the edit", async () => {
  const state = makeState();
  const edits = [];
  const sends = [];

  await queueTelegramStatusUpdate(state, "Compressing · 10%", undefined, {
    edit: async (...args) => edits.push(args),
    send: async (...args) => {
      sends.push(args);
      return { message_id: 900 };
    },
  });

  assert.deepEqual(edits, [[123, 789, "Compressing · 10%", undefined]]);
  assert.deepEqual(sends, []);
  assert.equal(state.statusMessageId, 789);
});

test("posts a reply when editing fails and edits that replacement next", async () => {
  const state = makeState();
  const edits = [];
  const sends = [];
  const editFailures = [];
  let shouldFailEdit = true;

  await queueTelegramStatusUpdate(state, "Preparing", undefined, {
    edit: async (...args) => {
      edits.push(args);
      if (shouldFailEdit) throw new Error("edit failed");
    },
    send: async (...args) => {
      sends.push(args);
      return { message_id: 900 };
    },
    onEditFailure: (error) => editFailures.push(error),
  });
  shouldFailEdit = false;
  await queueTelegramStatusUpdate(state, "Compressing · 20%", undefined, {
    edit: async (...args) => edits.push(args),
    send: async (...args) => {
      sends.push(args);
      return { message_id: 901 };
    },
  });

  assert.equal(state.statusMessageId, 900);
  assert.deepEqual(sends, [[123, "Preparing", undefined, 456]]);
  assert.deepEqual(
    edits.map(([, messageId]) => messageId),
    [789, 900],
  );
  assert.equal(editFailures.length, 1);
});

test("serializes status edits so a replacement ID is used by the next update", async () => {
  const state = makeState();
  const edits = [];
  let finishFirstSend;
  const firstSend = new Promise((resolve) => {
    finishFirstSend = resolve;
  });

  const firstUpdate = queueTelegramStatusUpdate(
    state,
    "First update",
    undefined,
    {
      edit: async (...args) => {
        edits.push(args);
        throw new Error("edit failed");
      },
      send: async () => {
        await firstSend;
        return { message_id: 900 };
      },
    },
  );
  const secondUpdate = queueTelegramStatusUpdate(
    state,
    "Second update",
    undefined,
    {
      edit: async (...args) => edits.push(args),
      send: async () => ({ message_id: 901 }),
    },
  );

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    edits.map(([, messageId]) => messageId),
    [789],
  );

  finishFirstSend();
  await Promise.all([firstUpdate, secondUpdate]);
  assert.deepEqual(
    edits.map(([, messageId]) => messageId),
    [789, 900],
  );
  assert.equal(state.statusMessageId, 900);
});

test("keeps the current message ID and reports failure if replacement cannot send", async () => {
  const state = makeState();
  const failures = [];

  await queueTelegramStatusUpdate(state, "Still compressing", undefined, {
    edit: async () => {
      throw new Error("edit failed");
    },
    send: async () => {
      throw new Error("send failed");
    },
    onFallbackFailure: (editError, sendError) =>
      failures.push([editError.message, sendError.message]),
  });

  assert.equal(state.statusMessageId, 789);
  assert.deepEqual(failures, [["edit failed", "send failed"]]);
});
