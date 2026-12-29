import { describe, expect, it } from 'vitest';
import { t, type MessageKey } from './i18n';
import {
  ADMIN_PROBLEM_WORDING,
  fieldErrorsOf,
  ApiError,
  call,
  problemMessage,
  problemOf,
  toProblem,
} from './problem';

const answer = (status: number, body?: unknown) => ({
  data: status < 400 ? body : undefined,
  error: status < 400 ? undefined : body,
  response: new Response(null, { status }),
});

describe('toProblem', () => {
  it('reads the fields the console branches on', () => {
    expect(
      toProblem(423, {
        reason: 'locked',
        until: '2026-01-01T21:44:00.000Z',
        tries_left: 0,
        retry_after_seconds: 30,
        request_id: 'req_1',
        cause: 'invited',
      }),
    ).toEqual({
      status: 423,
      reason: 'locked',
      cause: 'invited',
      until: '2026-01-01T21:44:00.000Z',
      triesLeft: 0,
      retryAfterSeconds: 30,
      requestId: 'req_1',
      errors: [],
    });
  });

  it('reads the limit and how much of it is used (a role at its holder limit)', () => {
    const problem = toProblem(409, { reason: 'illegal_state', limit: 2, used: 2 });
    expect([problem.limit, problem.used]).toEqual([2, 2]);
    expect(toProblem(409, { reason: 'illegal_state', limit: 'x' }).limit).toBeUndefined();
  });

  it('reads the read-only matrix keys a change named (A21, P-1209)', () => {
    const problem = toProblem(422, {
      reason: 'validation',
      read_only_keys: ['discovery.specs_per_day', 7, 'spotlight.priority'],
    });
    expect(problem.readOnlyKeys).toEqual(['discovery.specs_per_day', 'spotlight.priority']);
    expect('readOnlyKeys' in toProblem(422, { reason: 'validation' })).toBe(false);
  });

  it('keeps field errors and drops codes it does not know', () => {
    const problem = toProblem(422, {
      reason: 'validation',
      errors: [
        { path: 'password', code: 'breached' },
        { path: 'password', code: 'made_up' },
        { code: 'required' },
      ],
    });
    expect(problem.errors).toEqual([
      { path: 'password', code: 'breached' },
      { path: 'password', code: undefined },
    ]);
  });

  it("keeps a field error's position and reason where the API gives them (P-1206)", () => {
    const problem = toProblem(422, {
      reason: 'validation',
      errors: [
        {
          path: 'pattern',
          code: 'invalid_format',
          message: 'Refused (nested_quantifier) at position 4',
          reason: 'nested_quantifier',
          position: 4,
        },
        { path: 'name', code: 'required', position: -1, reason: 7 },
      ],
    });
    expect(problem.errors).toEqual([
      { path: 'pattern', code: 'invalid_format', reason: 'nested_quantifier', position: 4 },
      { path: 'name', code: 'required' },
    ]);
  });

  it('calls anything that is not a problem document a bad response', () => {
    expect(toProblem(502, '<html>').reason).toBe('bad_response');
    expect(toProblem(500, undefined).reason).toBe('bad_response');
    expect(toProblem(400, { tries_left: -1, reason: 'x' }).triesLeft).toBeUndefined();
  });
});

describe('call', () => {
  it('returns the data of a successful answer', async () => {
    await expect(call(Promise.resolve(answer(200, { ok: true })))).resolves.toEqual({ ok: true });
    await expect(call(Promise.resolve(answer(204)))).resolves.toBeUndefined();
  });

  it('throws the problem of a refusal', async () => {
    const error = await call(Promise.resolve(answer(401, { reason: 'invalid_credentials' }))).catch(
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(problemOf(error)).toMatchObject({ status: 401, reason: 'invalid_credentials' });
  });

  it('turns a request that never got an answer into no_connection', async () => {
    const error = await call(Promise.reject(new TypeError('Failed to fetch'))).catch(
      (thrown: unknown) => thrown,
    );
    expect(problemOf(error)).toMatchObject({ status: 0, reason: 'no_connection' });
  });
});

describe('problemMessage', () => {
  it('uses the catalogue sentence for the code', () => {
    expect(problemMessage(toProblem(429, { reason: 'rate_limited', retry_after_seconds: 7 }))).toBe(
      "That's a lot of tries. Wait 7 seconds and try again.",
    );
    expect(problemMessage(toProblem(0, { reason: 'no_connection' }))).toBe(
      "You're offline. Check your connection and try again.",
    );
  });

  it('P-1016: speaks to staff, not to a member, where the shared sentence would', () => {
    expect(problemMessage(toProblem(409, { reason: 'already_decided' }))).toBe(
      'That has already been decided. Refresh to see the decision.',
    );
    expect(problemMessage(toProblem(409, { reason: 'store_billed' }))).toBe(
      'This plan is billed by the app store. Change it in the store, not here.',
    );
    expect(problemMessage(toProblem(503, { reason: 'dependency_unavailable' }))).not.toContain(
      'our servers',
    );
    // A code whose shared sentence reads right to staff keeps it.
    expect(problemMessage(toProblem(409, { reason: 'illegal_state' }))).toBe(
      'That has already changed. Refresh to see where it stands now.',
    );
  });

  it('P-1016: every admin sentence is in the catalogue, and differs from the member one', () => {
    for (const [reason, key] of Object.entries(ADMIN_PROBLEM_WORDING)) {
      expect(t(key)).not.toBe(key);
      expect(t(key)).not.toBe(t(`error.${reason}` as MessageKey));
    }
  });

  it('falls back to the internal-error sentence for a code it does not know', () => {
    expect(problemMessage(toProblem(418, { reason: 'teapot', request_id: 'req_9' }))).toContain(
      'req_9',
    );
    expect(problemOf(new Error('x')).reason).toBe('bad_response');
  });
});

describe('fieldErrorsOf (P-1021, X8)', () => {
  const labels = { platforms: 'Platforms', reason: 'Reason' } as const;
  const paths = { platforms: 'platforms', reason: 'reason' } as const;

  it('puts an error inside a list or object (platforms.0) on its top-level field; the first error wins', () => {
    const problem = toProblem(422, {
      reason: 'validation',
      errors: [
        { path: 'platforms.0', code: 'not_allowed' },
        { path: 'platforms.1', code: 'required' },
      ],
    });
    expect(fieldErrorsOf(problem, paths, (field) => labels[field])).toEqual({
      platforms: "That choice for Platforms isn't available. Pick another.",
    });
  });

  it('leaves out a path the form has no field for, and anything that is not a validation problem', () => {
    const unknown = toProblem(422, {
      reason: 'validation',
      errors: [{ path: 'elsewhere', code: 'required' }],
    });
    expect(fieldErrorsOf(unknown, paths, (field) => labels[field])).toEqual({});
    const conflict = toProblem(409, {
      reason: 'illegal_state',
      errors: [{ path: 'reason', code: 'required' }],
    });
    expect(fieldErrorsOf(conflict, paths, (field) => labels[field])).toEqual({});
  });
});
