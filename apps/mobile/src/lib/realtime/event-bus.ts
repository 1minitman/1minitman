/**
 * The socket's events, by type (P-0810): the server's event types (`message.new`, `intro.started`,
 * …) with their `data` and the echoed frame id, plus the client's own `connected`,
 * `disconnected` and `resync` (open again after a gap: refetch). Each handler parses its own
 * payload with the contract's schema; a handler that throws does not stop the others.
 */
export type EventHandler = (data: unknown, frameId?: string) => void;

export interface EventBus {
  on(type: string, handler: EventHandler): () => void;
  emit(type: string, data: unknown, frameId?: string): void;
  clear(): void;
}

export const createEventBus = (onHandlerError?: (error: unknown) => void): EventBus => {
  const handlers = new Map<string, Set<EventHandler>>();
  return {
    on(type, handler) {
      const set = handlers.get(type) ?? new Set<EventHandler>();
      set.add(handler);
      handlers.set(type, set);
      return () => {
        set.delete(handler);
        if (set.size === 0) handlers.delete(type);
      };
    },
    emit(type, data, frameId) {
      for (const handler of [...(handlers.get(type) ?? [])]) {
        try {
          handler(data, frameId);
        } catch (error) {
          onHandlerError?.(error);
        }
      }
    },
    clear() {
      handlers.clear();
    },
  };
};
