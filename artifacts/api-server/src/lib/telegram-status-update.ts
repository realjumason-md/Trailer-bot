export type TelegramStatusMessageState = {
  chatId: number;
  sourceMessageId: number;
  statusMessageId?: number;
  statusMessageIds: number[];
  statusUpdateQueue?: Promise<void>;
  statusCompleted?: boolean;
};

type TelegramStatusMessage = {
  message_id: number;
};

type TelegramStatusUpdateHandlers = {
  edit: (
    chatId: number,
    messageId: number,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ) => Promise<void>;
  send: (
    chatId: number,
    text: string,
    replyMarkup?: Record<string, unknown>,
    replyToMessageId?: number,
  ) => Promise<TelegramStatusMessage>;
  onInitialSendFailure?: (error: unknown) => void;
  onEditFailure?: (error: unknown) => void;
  onFallbackFailure?: (editError: unknown, sendError: unknown) => void;
};

export function rememberTelegramStatusMessage(
  state: TelegramStatusMessageState,
  messageId: number,
): void {
  state.statusMessageId = messageId;
  if (!state.statusMessageIds.includes(messageId)) {
    state.statusMessageIds.push(messageId);
  }
}

export function queueTelegramStatusUpdate(
  state: TelegramStatusMessageState,
  text: string,
  replyMarkup: Record<string, unknown> | undefined,
  handlers: TelegramStatusUpdateHandlers,
): Promise<boolean> {
  const update = (state.statusUpdateQueue ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      if (state.statusCompleted) return false;
      if (state.statusMessageId == null) {
        try {
          const firstMessage = await handlers.send(
            state.chatId,
            text,
            replyMarkup,
            state.sourceMessageId,
          );
          rememberTelegramStatusMessage(state, firstMessage.message_id);
          return true;
        } catch (error) {
          handlers.onInitialSendFailure?.(error);
          return false;
        }
      }

      try {
        await handlers.edit(
          state.chatId,
          state.statusMessageId,
          text,
          replyMarkup,
        );
      } catch (editError) {
        try {
          const replacement = await handlers.send(
            state.chatId,
            text,
            replyMarkup,
            state.sourceMessageId,
          );
          rememberTelegramStatusMessage(state, replacement.message_id);
          handlers.onEditFailure?.(editError);
          return true;
        } catch (sendError) {
          handlers.onFallbackFailure?.(editError, sendError);
          return false;
        }
      }
      return true;
    });
  state.statusUpdateQueue = update.then(() => undefined);
  return update;
}

export async function finishTelegramStatus(
  state: TelegramStatusMessageState,
  text: string,
  replyMarkup: Record<string, unknown> | undefined,
  handlers: TelegramStatusUpdateHandlers,
  removeMessage: (chatId: number, messageId: number) => Promise<void>,
  onDeleteFailure?: (messageId: number, error: unknown) => void,
): Promise<boolean> {
  const delivered = await queueTelegramStatusUpdate(
    state,
    text,
    replyMarkup,
    handlers,
  );
  if (!delivered || state.statusMessageId == null) return false;

  state.statusCompleted = true;
  const finalMessageId = state.statusMessageId;
  const intermediateIds = [
    ...new Set(state.statusMessageIds.filter((id) => id !== finalMessageId)),
  ];
  const results = await Promise.allSettled(
    intermediateIds.map((messageId) => removeMessage(state.chatId, messageId)),
  );
  const failedIds: number[] = [];
  results.forEach((result, index) => {
    if (result.status === "rejected") {
      const messageId = intermediateIds[index];
      if (messageId == null) return;
      failedIds.push(messageId);
      onDeleteFailure?.(messageId, result.reason);
    }
  });

  state.statusMessageIds = [finalMessageId, ...failedIds];
  return true;
}
