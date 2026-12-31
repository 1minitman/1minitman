import { describe, expect, test } from 'bun:test';
import type { BlockMemberInput, UnblockMemberInput } from '@1minitman/db';
import { createMemberGuards } from '../../platform/auth/member';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  blockedListCodec,
  blockView,
  createBlockService,
  mountBlockRoutes,
  pageOf,
  REMATCH_HOURS,
  setting,
  UNDO_SECONDS,
  type BlockOutcome,
  type BlockStore,
  type UnblockOutcome,
} from './index';

// MOD-09-API-03 (P-0484): the block service and routes with a recording store. The database side
// is blocks.integration.test.ts and packages/db's change-set-0099.test.ts.

const A = '0190a8a4-0000-7000-8000-00000000000a';
const B = '0190a8a4-0000-7000-8000-00000000000b';
const BLOCK = '0190a8a4-0000-7000-8000-0000000000c1';
const CONV = '0190a8a4-0000-7000-8000-0000000000d1';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const logger = quiet as unknown as Logger;

const recordingStore = (answers: {
  block?: BlockOutcome;
  unblock?: UnblockOutcome;
  rows?: Awaited<ReturnType<BlockStore['list']>>;
}) => {
  const calls: { block: BlockMemberInput[]; unblock: UnblockMemberInput[]; list: unknown[] } = {
    block: [],
    unblock: [],
    list: [],
  };
  const store: BlockStore = {
    block: (input) => {
      calls.block.push(input);
      return Promise.resolve(
        answers.block ?? {
          ok: true,
          blockId: BLOCK,
          undoUntil: '2026-12-14T10:00:06.000Z',
          created: true,
          closed: [],
        },
      );
    },
    unblock: (input) => {
      calls.unblock.push(input);
      return Promise.resolve(
        answers.unblock ?? {
          ok: true,
          changed: true,
          via: 'undo_toast',
          closed: [],
          cancelledMeetups: [],
        },
      );
    },
    list: (input) => {
      calls.list.push(input);
      return Promise.resolve(answers.rows ?? []);
    },
  };
  return { store, calls };
};

const service = (
  store: BlockStore,
  options: {
    undo?: unknown;
    rematch?: unknown;
    signer?: Parameters<typeof createBlockService>[0]['signer'];
    announced?: unknown[];
  } = {},
) =>
  createBlockService({
    store,
    announce: (conversation, reason, actorId) => {
      options.announced?.push({ conversation, reason, actorId });
      return Promise.resolve();
    },
    config: { undoSeconds: () => options.undo, rematchHours: () => options.rematch },
    ...(options.signer ? { signer: options.signer } : {}),
    codec: blockedListCodec(),
    logger,
  });

describe('settings', () => {
  test('a whole number inside the bounds is used; anything else is the seeded value', () => {
    expect(setting(0, UNDO_SECONDS)).toBe(0);
    expect(setting(3600, UNDO_SECONDS)).toBe(3600);
    expect(setting(3601, UNDO_SECONDS)).toBe(6);
    expect(setting(-1, UNDO_SECONDS)).toBe(6);
    expect(setting(2.5, UNDO_SECONDS)).toBe(6);
    expect(setting('10', UNDO_SECONDS)).toBe(6);
    expect(setting(undefined, REMATCH_HOURS)).toBe(48);
    expect(setting(8760, REMATCH_HOURS)).toBe(8760);
    expect(setting(8761, REMATCH_HOURS)).toBe(48);
  });

  test('views and pages', () => {
    expect(blockView({ blockId: BLOCK, undoUntil: 'x' })).toEqual({ id: BLOCK, undo_until: 'x' });
    expect(pageOf([1, 2, 3], 2)).toEqual({ rows: [1, 2], more: true });
    expect(pageOf([1], 2)).toEqual({ rows: [1], more: false });
  });
});

describe('the block service', () => {
  test('block: the configured undo window reaches the store; created and repeat are told apart', async () => {
    const { store, calls } = recordingStore({});
    const result = await service(store, { undo: 30 }).block(A, {
      blocked_user_id: B,
      surface: 'chat_actions',
    });
    expect(calls.block).toEqual([
      { actorId: A, targetId: B, surface: 'chat_actions', undoSeconds: 30 },
    ]);
    expect(result).toEqual({
      created: true,
      block: { id: BLOCK, undo_until: '2026-12-14T10:00:06.000Z' },
    });
    const repeat = recordingStore({
      block: {
        ok: true,
        blockId: BLOCK,
        undoUntil: '2026-12-14T10:00:06.000Z',
        created: false,
        closed: [],
      },
    });
    expect(
      (await service(repeat.store).block(A, { blocked_user_id: B, surface: 'report' })).created,
    ).toBe(false);
    // A malformed config row falls back to the seeded 6 seconds.
    expect(repeat.calls.block[0]!.undoSeconds).toBe(6);
  });

  test('block: oneself is 422 self; a member who does not exist to the caller is 404', async () => {
    const self = recordingStore({ block: { ok: false, refusal: 'self' } });
    await expect(
      service(self.store).block(A, { blocked_user_id: A, surface: 'chat_actions' }),
    ).rejects.toMatchObject({
      code: 'validation',
      details: { errors: [{ path: 'blocked_user_id', code: 'self' }] },
    });
    const missing = recordingStore({ block: { ok: false, refusal: 'not_found' } });
    await expect(
      service(missing.store).block(A, { blocked_user_id: B, surface: 'chat_actions' }),
    ).rejects.toMatchObject({ code: 'not_found' });
    const invalid = recordingStore({ block: { ok: false, refusal: 'invalid' } });
    await expect(
      service(invalid.store).block(A, { blocked_user_id: B, surface: 'chat_actions' }),
    ).rejects.toThrow('block_member refused its arguments');
  });

  test('what a block or an unblock closed for good is announced as blocked, by the blocker', async () => {
    const closed = [{ id: CONV, userA: A, userB: B }];
    const announced: unknown[] = [];
    const { store } = recordingStore({
      block: {
        ok: true,
        blockId: BLOCK,
        undoUntil: '2026-12-14T10:00:06.000Z',
        created: true,
        closed,
      },
      unblock: { ok: true, changed: true, via: 'blocked_list', closed, cancelledMeetups: [] },
    });
    const blocks = service(store, { announced });
    await blocks.block(A, { blocked_user_id: B, surface: 'chat_actions' });
    await blocks.unblock(A, BLOCK);
    expect(announced).toEqual([
      { conversation: closed[0], reason: 'blocked', actorId: A },
      { conversation: closed[0], reason: 'blocked', actorId: A },
    ]);
  });

  test('unblock: the configured re-match wait reaches the store; not the caller’s block is 404', async () => {
    const { store, calls } = recordingStore({});
    await service(store, { rematch: 12 }).unblock(A, BLOCK);
    expect(calls.unblock).toEqual([{ actorId: A, blockId: BLOCK, rematchHours: 12 }]);
    const missing = recordingStore({ unblock: { ok: false, refusal: 'not_found' } });
    await expect(service(missing.store).unblock(A, BLOCK)).rejects.toMatchObject({
      code: 'not_found',
    });
    const invalid = recordingStore({ unblock: { ok: false, refusal: 'invalid' } });
    await expect(service(invalid.store).unblock(A, BLOCK)).rejects.toThrow(
      'unblock_member refused its arguments',
    );
  });

  test('list: one past the page, a cursor to the next, signed photos; a failed signature is no photo', async () => {
    const row = (n: number, photo: boolean) => ({
      blockId: `0190a8a4-0000-7000-8000-00000000010${n}`,
      userId: `0190a8a4-0000-7000-8000-00000000020${n}`,
      createdAt: `2026-12-14T10:00:0${n}.000Z`,
      cursor: {
        createdKey: `176570640${n}000000`,
        blockId: `0190a8a4-0000-7000-8000-00000000010${n}`,
      },
      undoUntil: `2026-12-14T10:00:1${n}.000Z`,
      nickname: photo ? `Nick${n}` : null,
      mainPhotoMediaId: photo ? `0190a8a4-0000-7000-8000-00000000030${n}` : null,
      mainPhotoVariants: photo ? { review: { key: 'k' } } : null,
    });
    const { store, calls } = recordingStore({ rows: [row(1, true), row(2, false), row(3, true)] });
    const signed: unknown[] = [];
    const blocks = service(store, {
      signer: {
        sign: (input) => {
          signed.push(input);
          return Promise.resolve({ url: 'https://signed', expires_at: '2026-12-14T10:05:00.000Z' });
        },
      },
    });
    const page = await blocks.list(A, { limit: 2 });
    expect(calls.list).toEqual([{ actorId: A, cursor: null, limit: 3 }]);
    expect(page.has_more).toBe(true);
    expect(page.items).toEqual([
      {
        block_id: row(1, true).blockId,
        user_id: row(1, true).userId,
        nickname: 'Nick1',
        photo_url: 'https://signed',
        photo_url_expires_at: '2026-12-14T10:05:00.000Z',
        blocked_at: row(1, true).createdAt,
        undo_until: row(1, true).undoUntil,
      },
      {
        block_id: row(2, false).blockId,
        user_id: row(2, false).userId,
        nickname: null,
        photo_url: null,
        photo_url_expires_at: null,
        blocked_at: row(2, false).createdAt,
        undo_until: row(2, false).undoUntil,
      },
    ]);
    expect(signed).toEqual([
      {
        variants: { review: { key: 'k' } },
        userId: row(1, true).userId,
        mediaId: row(1, true).mainPhotoMediaId,
        audience: 'member',
      },
    ]);
    await blocks.list(A, { limit: 2, cursor: page.next_cursor! });
    expect(calls.list[1]).toEqual({ actorId: A, cursor: row(2, false).cursor, limit: 3 });
    // Another list's cursor is refused as a 422 on `cursor`.
    await expect(blocks.list(A, { limit: 2, cursor: 'e30' })).rejects.toMatchObject({
      code: 'validation',
    });

    const failing = service(recordingStore({ rows: [row(1, true)] }).store, {
      signer: { sign: () => Promise.reject(new Error('storage down')) },
    });
    const last = await failing.list(A, { limit: 2 });
    expect(last).toMatchObject({ has_more: false, next_cursor: null });
    expect(last.items[0]).toMatchObject({ photo_url: null, photo_url_expires_at: null });
    // Without a signer, no photo URL.
    const unsigned = service(recordingStore({ rows: [row(1, true)] }).store);
    expect((await unsigned.list(A, { limit: 2 })).items[0]!.photo_url).toBeNull();
  });
});

describe('the block routes', () => {
  const app = (blocks?: ReturnType<typeof service>) => {
    const guards = createMemberGuards({
      tokens: {
        verify: (token) =>
          Promise.resolve(
            token === 'a' ? { memberId: A, sessionId: BLOCK, clientKind: 'app' } : null,
          ),
      },
      denyList: { isDenied: () => Promise.resolve(false) },
      recentAuth: { isRecent: () => Promise.resolve(true) },
      accountStatus: { statusOf: () => Promise.resolve('active') },
    });
    const root = createRouter();
    root.use('*', requestContext(logger));
    root.onError(errorHandler);
    root.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountBlockRoutes(v1, { guards, ...(blocks ? { blocks } : {}) });
    root.route('/', v1);
    return root;
  };
  const call = (target: ReturnType<typeof app>, method: string, path: string, body?: unknown) =>
    target.request(path, {
      method,
      headers: { authorization: 'Bearer a', 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

  test('201 for a new block, 200 for the live one, 204 to unblock, 200 for the list', async () => {
    const created = app(service(recordingStore({}).store));
    const res = await call(created, 'POST', '/v1/blocks', {
      blocked_user_id: B,
      surface: 'chat_actions',
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: BLOCK, undo_until: '2026-12-14T10:00:06.000Z' });
    const repeat = app(
      service(
        recordingStore({
          block: {
            ok: true,
            blockId: BLOCK,
            undoUntil: '2026-12-14T10:00:06.000Z',
            created: false,
            closed: [],
          },
        }).store,
      ),
    );
    expect(
      (await call(repeat, 'POST', '/v1/blocks', { blocked_user_id: B, surface: 'chat_actions' }))
        .status,
    ).toBe(200);
    expect((await call(created, 'DELETE', `/v1/blocks/${BLOCK}`)).status).toBe(204);
    const list = await call(created, 'GET', '/v1/me/blocked');
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({
      items: [],
      next_cursor: null,
      prev_cursor: null,
      has_more: false,
    });
  });

  test('unwired, each route is 503; without a token, 401; a body out of contract, 422', async () => {
    const bare = app();
    expect(
      (await call(bare, 'POST', '/v1/blocks', { blocked_user_id: B, surface: 'group' })).status,
    ).toBe(503);
    expect((await call(bare, 'DELETE', `/v1/blocks/${BLOCK}`)).status).toBe(503);
    expect((await call(bare, 'GET', '/v1/me/blocked')).status).toBe(503);
    expect((await bare.request('/v1/me/blocked')).status).toBe(401);
    const wired = app(service(recordingStore({}).store));
    expect(
      (await call(wired, 'POST', '/v1/blocks', { blocked_user_id: B, surface: 'elsewhere' }))
        .status,
    ).toBe(422);
    expect((await call(wired, 'DELETE', '/v1/blocks/not-a-uuid')).status).toBe(422);
  });
});

describe('meetup.updated after an unblock’s finalize (P-1365)', () => {
  const DATE = '0190a8a4-0000-7000-8000-0000000000d1';
  const OTHER_DATE = '0190a8a4-0000-7000-8000-0000000000d2';
  test('each date the finalize cancelled, once, in the actor’s context; none for an Undo', async () => {
    const sent: unknown[] = [];
    const meetupCancelled = (actorId: string, meetupId: string) => {
      sent.push({ actorId, meetupId });
      return Promise.resolve();
    };
    const withDates = recordingStore({
      unblock: {
        ok: true,
        changed: true,
        via: 'blocked_list',
        closed: [],
        cancelledMeetups: [DATE, OTHER_DATE],
      },
    });
    await createBlockService({
      store: withDates.store,
      announce: () => Promise.resolve(),
      meetupCancelled,
      config: { undoSeconds: () => 6, rematchHours: () => 48 },
      codec: blockedListCodec(),
      logger,
    }).unblock(A, BLOCK);
    expect(sent).toEqual([
      { actorId: A, meetupId: DATE },
      { actorId: A, meetupId: OTHER_DATE },
    ]);
    sent.length = 0;
    await createBlockService({
      store: recordingStore({}).store,
      announce: () => Promise.resolve(),
      meetupCancelled: () => Promise.reject(new Error('redis down')),
      config: { undoSeconds: () => 6, rematchHours: () => 48 },
      codec: blockedListCodec(),
      logger,
    }).unblock(A, BLOCK);
    expect(sent).toEqual([]);
  });
});
