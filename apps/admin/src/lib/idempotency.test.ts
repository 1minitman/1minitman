import { describe, expect, it } from 'vitest';
import { IDEMPOTENCY_HEADER, createActionKey, type IdempotencyHeader } from './idempotency';
import { ApiError } from './problem';

const counter = () => {
  let next = 0;
  return () => `key-${(next += 1)}`;
};
const unanswered = () => new ApiError({ status: 0, reason: 'no_connection', errors: [] });
const refused = () => new ApiError({ status: 422, reason: 'validation', errors: [] });

describe('createActionKey', () => {
  it('gives every action its own key', async () => {
    const action = createActionKey(counter());
    const seen: string[] = [];
    const send = (headers: IdempotencyHeader) => {
      seen.push(headers[IDEMPOTENCY_HEADER]);
      return Promise.resolve('ok');
    };
    await action.run({ a: 1 }, send);
    await action.run({ a: 1 }, send);
    expect(seen).toEqual(['key-1', 'key-2']);
  });

  it('reuses the key only for the same action after a try that got no answer', async () => {
    const action = createActionKey(counter());
    const seen: string[] = [];
    const fail = (error: Error) => (headers: IdempotencyHeader) => {
      seen.push(headers[IDEMPOTENCY_HEADER]);
      return Promise.reject(error);
    };
    const pass = (headers: IdempotencyHeader) => {
      seen.push(headers[IDEMPOTENCY_HEADER]);
      return Promise.resolve('ok');
    };

    await expect(action.run({ a: 1 }, fail(unanswered()))).rejects.toBeInstanceOf(ApiError);
    await action.run({ a: 1 }, pass);
    expect(seen).toEqual(['key-1', 'key-1']);

    // A refusal is an answer: the next try is a new action.
    await expect(action.run({ a: 1 }, fail(refused()))).rejects.toBeInstanceOf(ApiError);
    await action.run({ a: 1 }, pass);
    expect(seen.slice(2)).toEqual(['key-2', 'key-3']);

    // No answer, then a different body: a different action, so a different key.
    await expect(action.run({ a: 1 }, fail(unanswered()))).rejects.toBeInstanceOf(ApiError);
    await action.run({ a: 2 }, pass);
    expect(seen.slice(4)).toEqual(['key-4', 'key-5']);
  });

  it('keeps the key when the API asks for a fresh check first', async () => {
    const action = createActionKey(counter());
    const seen: string[] = [];
    const send = (answer: () => Promise<string>) => (headers: IdempotencyHeader) => {
      seen.push(headers[IDEMPOTENCY_HEADER]);
      return answer();
    };
    const reauth = () =>
      Promise.reject(new ApiError({ status: 403, reason: 'reauth_required', errors: [] }));
    const ok = () => Promise.resolve('ok');

    // Refused before anything ran, then sent again after "Confirm it's you": one key.
    await expect(action.run({ a: 1 }, send(reauth))).rejects.toBeInstanceOf(ApiError);
    await action.run({ a: 1 }, send(ok));
    expect(seen).toEqual(['key-1', 'key-1']);

    // The answer ended that action: the next one has its own key.
    await action.run({ a: 1 }, send(ok));
    expect(seen[2]).toBe('key-2');

    // Asked for a fresh check, then a different body: a different action.
    await expect(action.run({ a: 1 }, send(reauth))).rejects.toBeInstanceOf(ApiError);
    await action.run({ a: 2 }, send(ok));
    expect(seen.slice(3)).toEqual(['key-3', 'key-4']);
  });

  it('makes a UUID by default', async () => {
    let key = '';
    await createActionKey().run(null, (headers) => {
      key = headers[IDEMPOTENCY_HEADER];
      return Promise.resolve();
    });
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
