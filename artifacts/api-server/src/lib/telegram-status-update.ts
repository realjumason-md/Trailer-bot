export type TelegramStatusMessageState = {
  chatId: number;
  sourceMessageId: number;
  statusMessageId: number;
  statusUpdateQueue?: Promise<void>;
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
  onEditFailure?: (error: unknown) => void;
  onFallbackFailure?: (editError: unknown, sendError: unknown) => void;
};

export function queueTelegramStatusUpdate(
  state: TelegramStatusMessageState,
  text: string,
  replyMarkup: Record<string, unknown> | undefined,
  handlers: TelegramStatusUpdateHandlers,
): Promise<void> {
  const update = (state.statusUpdateQueue ?? Promise.resolve()).then(
    async () => {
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
          state.statusMessageId = replacement.message_id;
          handlers.onEditFailure?.(editError);
        } catch (sendError) {
          handlers.onFallbackFailure?.(editError, sendError);
        }
      }
    },
  );
  state.statusUpdateQueue = update;
  return update;
}
