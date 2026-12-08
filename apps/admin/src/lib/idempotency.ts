import { useState } from 'react';
import { ApiError } from './problem';

/**
 * The request header of 1MM-STD-13 (`Idempotency-Key`): a UUID the client makes when an action
 * starts. Written as the API contract names it, so it can be passed to the typed client as the
 * operation's declared header (`params.header`).
 */
export const IDEMPOTENCY_HEADER = 'idempotency-key';

/** The declared header of a write that takes a key. */
export type IdempotencyHeader = Record<typeof IDEMPOTENCY_HEADER, string>;

/** The refusal that asks for a fresh check before the write runs. */
const REAUTH_REQUIRED = 'reauth_required';

export interface ActionKey {
  /**
   * Sends one write with its key. A new action gets a new key. The key is kept only for the
   * same body, and only while the action is still open: the last try got no answer at all (the
   * request may or may not have arrived), or the API asked for a fresh check first
   * (`reauth_required`: nothing ran, and the API frees the key, so the request is sent again
   * with it after "Confirm it's you", admin spec A03). The retry of that same action then
   * carries the same key, so the API runs it once. Any other answer, success or refusal, ends
   * the action.
   */
  run: <T>(body: unknown, send: (header: IdempotencyHeader) => Promise<T>) => Promise<T>;
}

export const createActionKey = (newKey: () => string = () => crypto.randomUUID()): ActionKey => {
  // Memory only. The body is kept as text just to tell "the same action again" from a new one.
  let pending: { key: string; body: string } | undefined;
  return {
    run: async (body, send) => {
      const text = JSON.stringify(body ?? null);
      if (pending?.body !== text) pending = { key: newKey(), body: text };
      const { key } = pending;
      try {
        const result = await send({ [IDEMPOTENCY_HEADER]: key });
        pending = undefined;
        return result;
      } catch (error) {
        const open =
          error instanceof ApiError &&
          (error.problem.status === 0 || error.problem.reason === REAUTH_REQUIRED);
        if (!open) pending = undefined;
        throw error;
      }
    },
  };
};

/** One key holder per write, for the life of the component. */
export const useActionKey = (): ActionKey => useState(() => createActionKey())[0];

/** The API refused a key it has seen with another body, or whose answer it cannot repeat. */
export const KEY_REUSED = 'idempotency_key_reused';
