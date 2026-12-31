import { describe, expect, test } from 'bun:test';
import {
  closedFrames as sharedClosedFrames,
  type CloseConversationInput,
  type CloseConversationResult,
} from '@1minitman/db';
import { CLOSED_FRAME_CASES } from '@1minitman/db/test-support';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  closedFrames,
  createConversationCloser,
  mountUnmatchRoutes,
  type CloseStore,
  type UnmatchOutcome,
} from './index';

// Unmatch and the one close path (MOD-08-API-09, P-0453, TRX-266; rule 19): the frames rule, the
// service against a fake store (what is announced, to whom, with which reason), and the route.
// The SQL is packages/db's change-set-0091.test.ts and close.integration.test.ts here.

const ME = '0190a8a4-0000-7000-8000-000000000901';
const ADA = '0190a8a4-0000-7000-8000-000000000902';
const CONV = '0190a8a4-0000-7000-8000-000000000903';
const CONV2 = '0190a8a4-0000-7000-8000-000000000904';
const MATCH = '0190a8a4-0000-7000-8000-000000000905';

const quietLogger = (lines: string[] = []) => {
  const record = (...args: unknown[]) => lines.push(JSON.stringify(args));
  const logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => logger,
  } as unknown as Logger;
  return logger;
};

const harness = (
  over: {
    unmatch?: UnmatchOutcome;
    close?: CloseConversationResult;
    publishFails?: boolean;
  } = {},
) => {
  const frames: { userId: string; frame: unknown }[] = [];
  const calls: unknown[] = [];
  const lines: string[] = [];
  const store: CloseStore = {
    unmatch: (memberId, matchId) => {
      calls.push({ unmatch: [memberId, matchId] });
      return Promise.resolve(
        over.unmatch ?? { ok: true, closed: [{ id: CONV, userA: ME, userB: ADA }] },
      );
    },
    close: (input: CloseConversationInput) => {
      calls.push({ close: input });
      return Promise.resolve(over.close ?? { ok: true, userA: ME, userB: ADA, closed: true });
    },
  };
  const closer = createConversationCloser({
    store,
    publish: (userId, frame) => {
      if (over.publishFails) return Promise.reject(new TypeError('socket gone'));
      frames.push({ userId, frame });
      return Promise.resolve();
    },
    logger: quietLogger(lines),
  });
  return { closer, frames, calls, lines };
};

const closedFrame = (userId: string, conversation: string, reason: string) => ({
  userId,
  frame: { type: 'conversation.closed', data: { conversation_id: conversation, reason } },
});

describe('closedFrames', () => {
  test('a block is told to the blocker only; the member blocked is told unmatched', () => {
    expect(closedFrames({ userA: ME, userB: ADA }, 'blocked', ADA)).toEqual([
      { userId: ME, reason: 'unmatched' },
      { userId: ADA, reason: 'blocked' },
    ]);
  });
  // GAP-MOD09-52 (P-1371): the API's rule is the shared one in @1minitman/db, the function the
  // worker uses too, and it still runs every shared case (P-0497).
  test('is the shared rule itself, not a copy (parity with the worker)', () => {
    expect(closedFrames).toBe(sharedClosedFrames);
  });
  test.each(CLOSED_FRAME_CASES.map((c) => [c.name, c] as const))('shared case: %s', (_name, c) => {
    const ids = { a: ME, b: ADA } as const;
    expect(closedFrames({ userA: ME, userB: ADA }, c.reason, ids[c.actor])).toEqual(
      c.expected.map((e) => ({ userId: ids[e.member], reason: e.reason })),
    );
  });
  test('every other reason goes to both as it is', () => {
    for (const reason of [
      'unmatched',
      'declined',
      'moderation',
      'account_deleted',
      'expired',
    ] as const) {
      expect(closedFrames({ userA: ME, userB: ADA }, reason, ME)).toEqual([
        { userId: ME, reason },
        { userId: ADA, reason },
      ]);
    }
  });
});

describe('the close service', () => {
  test('unmatch: each closed conversation announced to both members as unmatched', async () => {
    const { closer, frames, calls } = harness({
      unmatch: {
        ok: true,
        closed: [
          { id: CONV, userA: ME, userB: ADA },
          { id: CONV2, userA: ME, userB: ADA },
        ],
      },
    });
    await closer.unmatch(ME, MATCH);
    expect(calls).toEqual([{ unmatch: [ME, MATCH] }]);
    expect(frames).toEqual([
      closedFrame(ME, CONV, 'unmatched'),
      closedFrame(ADA, CONV, 'unmatched'),
      closedFrame(ME, CONV2, 'unmatched'),
      closedFrame(ADA, CONV2, 'unmatched'),
    ]);
  });

  test('unmatch of a match no longer active: 204 path, no frame; not a participant: 404', async () => {
    const quiet = harness({ unmatch: { ok: true, closed: [] } });
    await quiet.closer.unmatch(ME, MATCH);
    expect(quiet.frames).toEqual([]);
    const stranger = harness({ unmatch: { ok: false, refusal: 'not_participant' } });
    await expect(stranger.closer.unmatch(ME, MATCH)).rejects.toMatchObject({ code: 'not_found' });
    expect(stranger.frames).toEqual([]);
  });

  test('closeConversation for a block: the blocker told blocked, the other unmatched', async () => {
    const { closer, frames, calls } = harness();
    const input = { conversationId: CONV, reason: 'blocked', actorId: ME } as const;
    expect(await closer.closeConversation(input)).toEqual({
      ok: true,
      userA: ME,
      userB: ADA,
      closed: true,
    });
    expect(calls).toEqual([{ close: input }]);
    expect(frames).toEqual([closedFrame(ME, CONV, 'blocked'), closedFrame(ADA, CONV, 'unmatched')]);
  });

  test('inside the undo window (hidden only) or refused: the result as it came, no frame', async () => {
    const hidden = harness({ close: { ok: true, userA: ME, userB: ADA, closed: false } });
    expect(
      await hidden.closer.closeConversation({
        conversationId: CONV,
        reason: 'blocked',
        actorId: ME,
      }),
    ).toMatchObject({ ok: true, closed: false });
    expect(hidden.frames).toEqual([]);
    const refused = harness({ close: { ok: false, refusal: 'not_blocked' } });
    expect(
      await refused.closer.closeConversation({
        conversationId: CONV,
        reason: 'blocked',
        actorId: ME,
      }),
    ).toEqual({ ok: false, refusal: 'not_blocked' });
    expect(refused.frames).toEqual([]);
  });

  test('a frame that cannot be published is logged by name only; the close stands', async () => {
    const { closer, lines } = harness({ publishFails: true });
    await closer.unmatch(ME, MATCH);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('close frame not published');
    expect(lines[0]).toContain('TypeError');
    expect(lines.join('\n')).not.toContain('socket gone');
  });

  test('announceClosed: for a caller that closed in its own transaction', async () => {
    const { closer, frames } = harness();
    await closer.announceClosed({ id: CONV, userA: ME, userB: ADA }, 'declined', ME);
    expect(frames).toEqual([closedFrame(ME, CONV, 'declined'), closedFrame(ADA, CONV, 'declined')]);
  });
});

describe('POST /v1/matches/{id}/unmatch', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (over: Parameters<typeof harness>[0] | null) => {
    const wired = over === null ? null : harness(over);
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(quietLogger()));
    app.onError(errorHandler);
    mountUnmatchRoutes(app, { guards, ...(wired ? { closer: wired.closer } : {}) });
    return { app, calls: wired?.calls ?? [] };
  };
  const post = (app: ReturnType<typeof appWith>['app'], id: string) =>
    app.request(`/v1/matches/${id}/unmatch`, { method: 'POST' });

  test('204 as the signed-in member; again 204; not a participant 404', async () => {
    const { app, calls } = appWith({});
    expect((await post(app, MATCH)).status).toBe(204);
    expect(calls).toEqual([{ unmatch: [ME, MATCH] }]);
    const quiet = appWith({ unmatch: { ok: true, closed: [] } }).app;
    expect((await post(quiet, MATCH)).status).toBe(204);
    const stranger = appWith({ unmatch: { ok: false, refusal: 'not_participant' } }).app;
    const refused = await post(stranger, MATCH);
    expect(refused.status).toBe(404);
    expect(refused.headers.get('content-type')).toContain('application/problem+json');
  });

  test('a match id that is not a UUID is 422; unwired, the route answers 503', async () => {
    const { app, calls } = appWith({});
    expect((await post(app, 'not-a-uuid')).status).toBe(422);
    expect(calls).toEqual([]);
    expect((await post(appWith(null).app, MATCH)).status).toBe(503);
  });
});
