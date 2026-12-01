import {
  MAX_TELEGRAM_INBOX_MESSAGES,
  type TelegramInboxStore,
  type TelegramInboxUser,
} from "./telegram-inbox.ts";
import { formatBytes } from "./telegram-format.ts";

const INBOX_USERS_PER_PAGE = 8;

type InboxScreen = {
  text: string;
  replyMarkup: Record<string, unknown>;
};

export function inboxHomeKeyboard(
  inbox: Pick<TelegramInboxStore, "listUsers">,
): Record<string, unknown> {
  const userCount = inbox.listUsers(MAX_TELEGRAM_INBOX_MESSAGES).length;
  return {
    inline_keyboard: [
      [
        {
          text: `👥 Users (${userCount})`,
          callback_data: "inbox:users:0",
        },
      ],
    ],
  };
}

export function inboxHomeText(): string {
  return [
    "Owner inbox",
    "",
    "Browse recent private-chat users, view their messages, and reply from here.",
    `The inbox keeps up to ${MAX_TELEGRAM_INBOX_MESSAGES} recent messages.`,
  ].join("\n");
}

export function inboxUserLabel(
  user: Pick<TelegramInboxUser, "firstName" | "username">,
): string {
  return (user.username ? `@${user.username}` : user.firstName)
    .trim()
    .replace(/\s+/gu, " ")
    .slice(0, 40);
}

export function inboxUsersScreen(
  inbox: Pick<TelegramInboxStore, "listUsers">,
  page: number,
): InboxScreen {
  const allUsers = inbox.listUsers(MAX_TELEGRAM_INBOX_MESSAGES);
  const pageCount = Math.max(
    1,
    Math.ceil(allUsers.length / INBOX_USERS_PER_PAGE),
  );
  const selectedPage = Math.min(Math.max(0, page), pageCount - 1);
  const users = allUsers.slice(
    selectedPage * INBOX_USERS_PER_PAGE,
    (selectedPage + 1) * INBOX_USERS_PER_PAGE,
  );
  const rows = users.map((user) => [
    {
      text: `${inboxUserLabel(user)} · ${user.messageCount}`,
      callback_data: `inbox:user:${user.userId}:${selectedPage}`,
    },
  ]);
  const navigation = [];
  if (selectedPage > 0) {
    navigation.push({
      text: "◀ Previous",
      callback_data: `inbox:users:${selectedPage - 1}`,
    });
  }
  if (selectedPage + 1 < pageCount) {
    navigation.push({
      text: "Next ▶",
      callback_data: `inbox:users:${selectedPage + 1}`,
    });
  }
  if (navigation.length > 0) rows.push(navigation);
  rows.push([{ text: "Inbox menu", callback_data: "inbox:home" }]);

  return {
    text:
      allUsers.length === 0
        ? "No recent private-chat users have messaged the bot yet."
        : `Recent users · page ${selectedPage + 1}/${pageCount}\nSelect a user to view recent messages and reply.\n\n${allUsers.length} user(s) in the latest ${MAX_TELEGRAM_INBOX_MESSAGES} messages.`,
    replyMarkup: { inline_keyboard: rows },
  };
}

function formatInboxTimestamp(timestamp: number): string {
  return `${new Date(timestamp).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function formatInboxUser(user: TelegramInboxUser): string {
  const handle = inboxUserLabel(user);
  return `${handle} · ID ${user.userId} · ${user.messageCount} message(s) · last seen ${formatInboxTimestamp(user.lastMessageAt)}`;
}

export function inboxUserScreen(
  inbox: Pick<TelegramInboxStore, "getUser" | "getMessages">,
  userId: number,
  page: number,
): InboxScreen | null {
  const user = inbox.getUser(userId);
  if (!user) return null;
  const messages = inbox.getMessages(userId, 5);
  const conversation = messages.map((entry) => {
    const fileDetails = [
      entry.fileName,
      entry.fileSize == null ? undefined : formatBytes(entry.fileSize),
    ]
      .filter(Boolean)
      .join(" · ");
    const content = entry.text.replace(/\s+/gu, " ").slice(0, 450);
    const details = [fileDetails, content].filter(Boolean).join(" — ");
    return `${formatInboxTimestamp(entry.receivedAt)} · ${entry.contentType}${details ? ` · ${details}` : ""}`;
  });

  return {
    text: `${formatInboxUser(user)}\n\nRecent messages (latest 5; long text is shortened):\n${conversation.join("\n\n") || "No messages saved."}`,
    replyMarkup: {
      inline_keyboard: [
        [
          {
            text: "↩ Reply",
            callback_data: `inbox:reply:${user.userId}`,
          },
        ],
        [
          {
            text: "◀ Back to users",
            callback_data: `inbox:users:${page}`,
          },
          { text: "Inbox menu", callback_data: "inbox:home" },
        ],
      ],
    },
  };
}
