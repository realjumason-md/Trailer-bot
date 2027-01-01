import assert from "node:assert/strict";
import test from "node:test";
import {
  telegramBotMenuCommand,
  telegramBotMenuKeyboard,
  TELEGRAM_BOT_MENU_BUTTONS,
} from "./telegram-bot-menu.ts";

test("maps the reply-keyboard buttons to their existing command handlers", () => {
  assert.equal(telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.help), "/help");
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.results),
    "/results",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.status),
    "/status",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.cancelWaiting),
    "/cancel waiting",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.stopActive),
    "/cancel active",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.chatId),
    "/chatid",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.runtimeSettings),
    "/railwayvars",
  );
  assert.equal(
    telegramBotMenuCommand(TELEGRAM_BOT_MENU_BUTTONS.openInbox),
    null,
  );
  assert.equal(telegramBotMenuCommand("640p"), null);
});

test("shows the inbox button only in the owner menu", () => {
  const menu = telegramBotMenuKeyboard();
  const ownerMenu = telegramBotMenuKeyboard(true);
  const buttonTexts = menu.keyboard.flat().map((button) => button.text);
  const ownerButtonTexts = ownerMenu.keyboard
    .flat()
    .map((button) => button.text);

  assert.equal(menu.is_persistent, true);
  assert.equal(menu.resize_keyboard, true);
  assert.deepEqual(
    buttonTexts,
    Object.values(TELEGRAM_BOT_MENU_BUTTONS).filter(
      (text) => text !== TELEGRAM_BOT_MENU_BUTTONS.openInbox,
    ),
  );
  assert.deepEqual(ownerButtonTexts, Object.values(TELEGRAM_BOT_MENU_BUTTONS));
});
