import { useCallback, useRef } from 'react';
import { toAppError } from './errors';
import { uuidv7 } from './id';

/**
 * P-1168 (TRX-942): one `Idempotency-Key` per member action, so a retry after a lost answer gets
 * the first answer back instead of a refusal for something that worked (`not_pending`,
 * `already_sent`, `already_decided`, `already_requested`). The server keys these writes since
 * P-1172 (TRX-946).
 */

/** How long a retry waits when the first try is still being handled (409 `idempotency_in_progress`). */
export const IN_PROGRESS_WAIT_MS = 2_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sends a keyed write. When the server is still handling the first try with this key (409
 * `idempotency_in_progress`), waits `IN_PROGRESS_WAIT_MS` and sends once more with the same key;
 * if that is still in progress the error goes to the screen ("still working on it") and the
 * member's Retry keeps the key. Never a new key.
 */
export const sendKeyed = async <T>(
  send: () => Promise<T>,
  wait: (ms: number) => Promise<void> = pause,
): Promise<T> => {
  try {
    return await send();
  } catch (thrown) {
    if (toAppError(thrown).reason !== 'idempotency_in_progress') throw thrown;
    await wait(IN_PROGRESS_WAIT_MS);
    return send();
  }
};

export interface KeyedActionOptions {
  newKey?: () => string;
  wait?: (ms: number) => Promise<void>;
}

/**
 * A screen's keyed writes. `send(action, call)` names what the member is doing, body included (the
 * request, the decision, the text): the same action again (Retry) keeps its key, and anything else
 * is a new action with a new key, since the server refuses one key with another body. The key is
 * let go once the action succeeds, so the next tap is a new action; after a failure Retry keeps it.
 * A 409 `idempotency_key_reused` also lets it go, so the next try starts over.
 */
export const useKeyedAction = ({ newKey = uuidv7, wait = pause }: KeyedActionOptions = {}) => {
  const current = useRef<{ action: string; key: string } | null>(null);
  const send = useCallback(
    async <T>(action: string, call: (key: string) => Promise<T>): Promise<T> => {
      if (current.current?.action !== action) current.current = { action, key: newKey() };
      const { key } = current.current;
      try {
        const result = await sendKeyed(() => call(key), wait);
        if (current.current?.key === key) current.current = null;
        return result;
      } catch (thrown) {
        if (toAppError(thrown).reason === 'idempotency_key_reused' && current.current?.key === key)
          current.current = null;
        throw thrown;
      }
    },
    [newKey, wait],
  );
  return send;
};
