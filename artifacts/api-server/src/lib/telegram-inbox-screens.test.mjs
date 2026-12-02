import assert from "node:assert/strict";
import test from "node:test";
import {
  inboxHomeKeyboard,
  inboxHomeText,
  inboxUserLabel,
  inboxUserScreen,
  inboxUsersScreen,
} from "./telegram-inbox-screens.ts";

const users = Array.from({ length: 10 }, (_, index) => ({
  userId: index + 1,
  chatId: index + 1,
  firstName: `User ${index + 1}`,
  messageCount: index + 1,
  lastMessageAt: Date.UTC(2026, 0, index + 1),
}));

function makeInbox() {
  return {
    listUsers: (limit) => users.slice(0, limit),
    getUser: (userId) => users.find((user) => user.userId === userId),
    getMessages: (userId, limit) =>
      userId === 1
        ? [
            {
              userId,
              contentType: "video",
              text: `  ${"hello ".repeat(100)}  `,
              fileName: "clip.mp4",
              fileSize: 1_500_000,
              receivedAt: Date.UTC(2026, 0, 2, 3, 4),
            },
          ].slice(-limit)
        : [],
  };
}

test("renders the inbox home and paginated user list", () => {
  const inbox = makeInbox();
  const home = inboxHomeKeyboard(inbox);
  assert.match(inboxHomeText(), /Owner inbox/u);
  assert.equal(home.inline_keyboard[0][0].callback_data, "inbox:users:0");

  const firstPage = inboxUsersScreen(inbox, 0);
  assert.match(firstPage.text, /page 1\/2/u);
  assert.equal(firstPage.replyMarkup.inline_keyboard.length, 10);
  assert.equal(
    firstPage.replyMarkup.inline_keyboard[8][0].callback_data,
    "inbox:users:1",
  );

  const lastPage = inboxUsersScreen(inbox, 99);
  assert.match(lastPage.text, /page 2\/2/u);
  assert.equal(
    lastPage.replyMarkup.inline_keyboard[2][0].callback_data,
    "inbox:users:0",
  );
});

test("renders a user's latest messages with bounded text and reply actions", () => {
  const screen = inboxUserScreen(makeInbox(), 1, 0);
  assert.ok(screen);
  assert.match(screen.text, /@|User 1/u);
  assert.match(screen.text, /clip\.mp4 · 1\.5 MB/u);
  assert.equal(screen.text.includes("hello ".repeat(100)), false);
  assert.equal(
    screen.replyMarkup.inline_keyboard[0][0].callback_data,
    "inbox:reply:1",
  );
  assert.equal(inboxUserScreen(makeInbox(), 99, 0), null);
});

test("normalizes inbox labels and includes an empty-state screen", () => {
  assert.equal(
    inboxUserLabel({ firstName: "  Ada   Lovelace  " }),
    "Ada Lovelace",
  );
  const emptyInbox = { listUsers: () => [] };
  assert.match(
    inboxUsersScreen(emptyInbox, 0).text,
    /No recent private-chat users/u,
  );
});
