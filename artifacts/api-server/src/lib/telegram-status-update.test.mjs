import assert from "node:assert/strict";
import test from "node:test";

import {
  finishTelegramStatus,
  queueTelegramStatusUpdate,
} from "./telegram-status-update.ts";

function makeState() {
  return {
    chatId: 123,
    sourceMessageId: 456,
    statusMessageId: 789,
    statusMessageIds: [789],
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

test("sends the first status as a reply when no status message exists", async () => {
  const state = {
    chatId: 123,
    sourceMessageId: 456,
    statusMessageIds: [],
  };
  const sends = [];

  const delivered = await queueTelegramStatusUpdate(
    state,
    "Preparing",
    undefined,
    {
      edit: async () => assert.fail("there is no message to edit"),
      send: async (...args) => {
        sends.push(args);
        return { message_id: 789 };
      },
    },
  );

  assert.equal(delivered, true);
  assert.deepEqual(sends, [[123, "Preparing", undefined, 456]]);
  assert.equal(state.statusMessageId, 789);
  assert.deepEqual(state.statusMessageIds, [789]);
});

test("posts one replied fallback, removes the old status, and edits the replacement", async () => {
  const state = makeState();
  const edits = [];
  const sends = [];
  const removed = [];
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
    remove: async (...args) => removed.push(args),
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
  assert.deepEqual(removed, [[123, 789]]);
  assert.deepEqual(state.statusMessageIds, [900]);
});

test("does not flood with repeated replacement messages when edits keep failing", async () => {
  const state = makeState();
  const sends = [];
  const removed = [];
  const handlers = {
    edit: async () => {
      throw new Error("edit failed");
    },
    send: async (...args) => {
      sends.push(args);
      return { message_id: 900 };
    },
    remove: async (...args) => removed.push(args),
  };

  const firstDelivered = await queueTelegramStatusUpdate(
    state,
    "First progress",
    undefined,
    handlers,
  );
  const secondDelivered = await queueTelegramStatusUpdate(
    state,
    "Second progress",
    undefined,
    handlers,
  );

  assert.equal(firstDelivered, true);
  assert.equal(secondDelivered, false);
  assert.deepEqual(sends, [[123, "First progress", undefined, 456]]);
  assert.deepEqual(removed, [[123, 789]]);
  assert.equal(state.statusMessageId, 900);
  assert.deepEqual(state.statusMessageIds, [900]);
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
  assert.deepEqual(state.statusMessageIds, [789, 900]);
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

test("keeps the final status and removes all earlier status replies", async () => {
  const state = {
    ...makeState(),
    statusMessageId: 901,
    statusMessageIds: [789, 900, 901],
  };
  const edits = [];
  const removed = [];

  const delivered = await finishTelegramStatus(
    state,
    "Done compressing.",
    { inline_keyboard: [] },
    {
      edit: async (...args) => edits.push(args),
      send: async () => ({ message_id: 902 }),
    },
    async (chatId, messageId) => removed.push([chatId, messageId]),
  );

  assert.equal(delivered, true);
  assert.deepEqual(edits, [
    [123, 901, "Done compressing.", { inline_keyboard: [] }],
  ]);
  assert.deepEqual(removed, [
    [123, 789],
    [123, 900],
  ]);
  assert.equal(state.statusMessageId, 901);
  assert.deepEqual(state.statusMessageIds, [901]);
  assert.equal(state.statusCompleted, true);

  const updateAfterFinish = await queueTelegramStatusUpdate(
    state,
    "Stale progress",
    undefined,
    {
      edit: async () => assert.fail("completed status should not be edited"),
      send: async () =>
        assert.fail("completed status should not send fallback"),
    },
  );
  assert.equal(updateAfterFinish, false);
});

test("uses a replied fallback as final status and deletes the old messages", async () => {
  const state = {
    ...makeState(),
    statusMessageIds: [789, 900],
  };
  const sends = [];
  const removed = [];

  const delivered = await finishTelegramStatus(
    state,
    "Done compressing.",
    undefined,
    {
      edit: async () => {
        throw new Error("edit failed");
      },
      send: async (...args) => {
        sends.push(args);
        return { message_id: 901 };
      },
    },
    async (chatId, messageId) => removed.push([chatId, messageId]),
  );

  assert.equal(delivered, true);
  assert.deepEqual(sends, [[123, "Done compressing.", undefined, 456]]);
  assert.deepEqual(removed, [
    [123, 789],
    [123, 900],
  ]);
  assert.equal(state.statusMessageId, 901);
  assert.deepEqual(state.statusMessageIds, [901]);
});

test("does not delete statuses when the final status cannot be delivered", async () => {
  const state = {
    ...makeState(),
    statusMessageIds: [789, 900],
  };
  const removed = [];

  const delivered = await finishTelegramStatus(
    state,
    "Done compressing.",
    undefined,
    {
      edit: async () => {
        throw new Error("edit failed");
      },
      send: async () => {
        throw new Error("send failed");
      },
    },
    async (chatId, messageId) => removed.push([chatId, messageId]),
  );

  assert.equal(delivered, false);
  assert.deepEqual(removed, [[123, 900]]);
  assert.deepEqual(state.statusMessageIds, [789]);
  assert.equal(state.statusCompleted, true);
});

test("keeps undeleted intermediate IDs when a deletion fails", async () => {
  const state = {
    ...makeState(),
    statusMessageId: 901,
    statusMessageIds: [789, 900, 901],
  };
  const failures = [];

  await finishTelegramStatus(
    state,
    "Done compressing.",
    undefined,
    {
      edit: async () => undefined,
      send: async () => ({ message_id: 902 }),
    },
    async (_chatId, messageId) => {
      if (messageId === 900) throw new Error("delete failed");
    },
    (messageId, error) => failures.push([messageId, error.message]),
  );

  assert.deepEqual(state.statusMessageIds, [901, 900]);
  assert.deepEqual(failures, [[900, "delete failed"]]);
});
