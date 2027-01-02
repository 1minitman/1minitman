import { describe, expect, test } from 'bun:test';
import { DM_SPAM_WEIGHTS_DEFAULT } from '@1minitman/contracts';
import type { DmAnswerResult, SendDirectSpecInput, SendDirectSpecResult } from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import type { Logger } from '../../platform/logger';
import type { AbuseRuleEvaluator, AbuseVerdict } from '../member-identity';
import type { SpamSignals } from './domain/spam-score';
import {
  nullChatSigner,
  createDirectSpecs,
  intOr,
  limitOf,
  mountDirectSpecRoutes,
  overFairUse,
  REQUESTS_PAGE_SIZE,
  requestsCodec,
  type DirectSpecStore,
  type InboxRow,
} from './index';

/** P-1106: a media id is a UUID in the contract. */
const M_ADA = '0190a8a4-0000-7000-9000-0000000000ad';

// Direct Specs and DM requests (MOD-08-API-08, P-0452, TRX-264): the rules, the service against
// fakes (the gates in order, each refusal's answer, the frames), the routes, and every log line
// watched for the note. The SQL is packages/db's direct-specs.test.ts and
// direct-specs.integration.test.ts.

const ME = '0190a8a4-0000-7000-8000-000000000601';
const ADA = '0190a8a4-0000-7000-8000-000000000602';
const CONV = '0190a8a4-0000-7000-8000-000000000603';
const REQ = '0190a8a4-0000-7000-8000-000000000604';
const NOTE = 'call me on oh-eight-oh, the usual place';
const AT = new Date('2026-12-12T09:00:00.000Z');

const sentOk: SendDirectSpecResult = {
  ok: true,
  id: REQ,
  conversationId: CONV,
  status: 'pending',
  isCrossBorder: false,
  createdAt: AT,
  expiresAt: new Date('2026-12-26T09:00:00.000Z'),
};

const inboxRow = (i: number): InboxRow => ({
  id: `0190a8a4-0000-7000-8000-${String(700 + i).padStart(12, '0')}`,
  conversationId: CONV,
  kind: 'direct_spec',
  status: 'pending',
  note: NOTE,
  promptAnswerId: null,
  isCrossBorder: false,
  createdAt: new Date(AT.getTime() - i * 60_000),
  expiresAt: new Date('2026-12-26T09:00:00.000Z'),
  cursorKey: String((AT.getTime() - i * 60_000) * 1000),
  sender: {
    userId: ADA,
    nickname: 'Ada',
    age: 29,
    isVerified: true,
    mainPhotoMediaId: i === 0 ? M_ADA : null,
  },
});

const harness = (
  over: {
    entitlements?: Record<string, unknown>;
    blocked?: boolean;
    send?: (input: SendDirectSpecInput) => SendDirectSpecResult;
    accept?: (slotLimit: number | null) => DmAnswerResult;
    decline?: () => DmAnswerResult;
    inbox?: InboxRow[];
    openedToday?: number;
    config?: Record<string, unknown>;
    publishFails?: boolean;
    context?: boolean;
    signals?: Partial<Omit<SpamSignals, 'noteFlagged'>>;
    matches?: AbuseVerdict['matches'];
    pageSize?: () => number;
    /** P-1106: photos processed before the named sizes (the main rendition signs, no size does). */
    legacy?: boolean;
  } = {},
) => {
  const calls: { kind: string; value: unknown }[] = [];
  const lines: string[] = [];
  const record = (...args: unknown[]) => lines.push(JSON.stringify(args));
  const logger = {
    debug: record,
    info: record,
    warn: record,
    error: record,
    child: () => logger,
  } as unknown as Logger;
  const store: DirectSpecStore = {
    send: (_m, input) => {
      calls.push({ kind: 'send', value: input });
      return Promise.resolve((over.send ?? (() => sentOk))(input));
    },
    inbox: (_m, list, after, limit) => {
      calls.push({ kind: 'inbox', value: { list, after, limit } });
      const all = over.inbox ?? [];
      const from = after ? all.findIndex((row) => row.id === after.id) + 1 : 0;
      return Promise.resolve(all.slice(from, from + limit));
    },
    answerContext: () =>
      Promise.resolve(over.context === false ? null : { senderId: ADA, conversationId: CONV }),
    accept: (_m, _r, slotLimit) => {
      calls.push({ kind: 'accept', value: slotLimit });
      return Promise.resolve(
        (over.accept ?? (() => ({ ok: true, conversationId: CONV })))(slotLimit),
      );
    },
    decline: () =>
      Promise.resolve((over.decline ?? (() => ({ ok: true, conversationId: CONV })))()),
    openedToday: () => Promise.resolve(over.openedToday ?? 1),
    config: (key) => Promise.resolve(over.config?.[key]),
    // A settled sender: a year-old account, nothing sent lately, nothing answered.
    spamSignals: (_m, recentDays) => {
      calls.push({ kind: 'spamSignals', value: recentDays });
      return Promise.resolve({
        accountAgeHours: 24 * 365,
        sentLastHour: 0,
        sentLastDay: 0,
        answeredRecent: 0,
        declinedRecent: 0,
        ...over.signals,
      });
    },
  };
  const entitlements = {
    resolve: () =>
      Promise.resolve({
        entitlements: over.entitlements ?? {
          'direct_specs.per_week': 20,
          'chat.full': true,
          'chat.open_conversations': null,
        },
      }),
  } as unknown as EntitlementResolver;
  const abuse: AbuseRuleEvaluator = {
    evaluate: (check) => {
      calls.push({ kind: 'abuse', value: check.surface });
      return Promise.resolve({ matches: over.matches ?? [], blocked: over.blocked === true });
    },
  };
  const service = createDirectSpecs({
    store,
    entitlements,
    abuse,
    signer: {
      ...nullChatSigner,
      photo: ({ mediaId, variant }) =>
        Promise.resolve(
          variant && over.legacy
            ? null
            : `https://media.test/${mediaId}${variant ? `/${variant}` : ''}`,
        ),
    },
    codec: requestsCodec(),
    publish: (userId, frame) => {
      calls.push({ kind: 'publish', value: { userId, type: frame.type, data: frame.data } });
      return over.publishFails ? Promise.reject(new Error('gateway down')) : Promise.resolve();
    },
    logger,
    ...(over.pageSize ? { pageSize: over.pageSize } : {}),
  });
  return { service, calls, lines };
};

describe('the Direct Spec rules', () => {
  test('config numbers, entitlement limits and the fair-use soft cap', () => {
    expect(intOr(5, 1)).toBe(5);
    expect(intOr(0, 7)).toBe(7);
    expect(intOr(0, 7, 0)).toBe(0);
    expect(intOr('x', 7)).toBe(7);
    expect(limitOf(20)).toBe(20);
    expect(limitOf(0)).toBe(0);
    expect(limitOf(null)).toBeNull();
    expect(limitOf(-1)).toBeNull();
    expect(overFairUse(101, 100)).toBe(true);
    expect(overFairUse(100, 100)).toBe(false);
  });
});

describe('sending a Direct Spec', () => {
  test('Gold sends: the note checked as a dm_note, the limits passed down, the recipient told', async () => {
    const { service, calls, lines } = harness({
      config: { 'gold.new_account_abroad_ds_7d': 3, 'dm_request.expiry_days': 10 },
    });
    expect(await service.send(ME, { target_id: ADA, note: NOTE }, 'en')).toEqual({
      id: REQ,
      conversation_id: CONV,
      kind: 'direct_spec',
      status: 'pending',
      recipient_id: ADA,
      note: NOTE,
      prompt_answer_id: null,
      is_cross_border: false,
      created_at: AT.toISOString(),
      expires_at: '2026-12-26T09:00:00.000Z',
    });
    expect(calls.find((c) => c.kind === 'abuse')?.value).toBe('dm_note');
    expect(calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      senderId: ME,
      targetId: ADA,
      weekLimit: 20,
      abroadLimit: 3,
      expiryDays: 10,
      spamScore: 0,
      filtered: false,
    });
    expect(calls.find((c) => c.kind === 'publish')?.value).toEqual({
      userId: ADA,
      type: 'request.new',
      data: { request_id: REQ, conversation_id: CONV, kind: 'direct_spec', status: 'pending' },
    });
    expect(lines.join('')).not.toContain(NOTE);
  });

  // Rule 18 (P-0782, GAP-MOD08-32): likely spam lands in Filtered; the sender is never told, and
  // the request is still sent.
  test('rule 18: a likely-spam Direct Spec is sent Filtered, its score stored, the sender shown pending', async () => {
    const sentFiltered = (input: SendDirectSpecInput): SendDirectSpecResult => ({
      ...sentOk,
      status: input.filtered ? 'filtered' : 'pending',
    });
    // A brand-new account (0.2) and a warned note (0.5): 0.7, the seeded threshold.
    const spammy = harness({
      send: sentFiltered,
      signals: { accountAgeHours: 0 },
      matches: [{ ruleId: 'r1', key: 'contact.phone', action: 'warn_receiver' }],
    });
    const body = await spammy.service.send(ME, { target_id: ADA, note: NOTE }, 'en');
    expect(body.status).toBe('pending');
    expect(body).not.toHaveProperty('spam_score');
    expect(spammy.calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      spamScore: 0.7,
      filtered: true,
    });
    // The recipient's frame says where it landed: their Filtered list.
    expect(spammy.calls.find((c) => c.kind === 'publish')?.value).toMatchObject({
      data: { status: 'filtered' },
    });

    // The same signals under a higher threshold stay pending; a flag match counts like a warning.
    const raised = harness({
      send: sentFiltered,
      signals: { accountAgeHours: 0 },
      matches: [{ ruleId: 'r2', key: 'money.ask', action: 'flag' }],
      config: { 'dm_request.filter_min_score': 0.71 },
    });
    await raised.service.send(ME, { target_id: ADA, note: NOTE }, 'en');
    expect(raised.calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      spamScore: 0.7,
      filtered: false,
    });

    // An auto_restrict (velocity) match is not the note's content: no note signal.
    const velocity = harness({
      matches: [{ ruleId: 'r3', key: 'dm.velocity', action: 'auto_restrict' }],
    });
    await velocity.service.send(ME, { target_id: ADA, note: NOTE }, 'en');
    expect(velocity.calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      spamScore: 0,
      filtered: false,
    });
    for (const run of [spammy, raised, velocity]) {
      expect(run.lines.join('')).not.toContain(NOTE);
    }
  });

  // P-1002 (TRX-778): the numbers come from `dm_request.spam_weights`; one that does not fit scores
  // with P-0782's defaults and is logged.
  test('dm_request.spam_weights sets the numbers; a value that does not fit scores with the defaults', async () => {
    const spammy = {
      signals: { accountAgeHours: 0 },
      matches: [{ ruleId: 'r1', key: 'contact.phone', action: 'warn_receiver' as const }],
    };
    const quiet = harness({
      ...spammy,
      config: {
        'dm_request.spam_weights': {
          ...DM_SPAM_WEIGHTS_DEFAULT,
          recent_answer_days: 14,
          weights: { ...DM_SPAM_WEIGHTS_DEFAULT.weights, note_flagged: 0 },
        },
      },
    });
    await quiet.service.send(ME, { target_id: ADA, note: NOTE }, 'en');
    expect(quiet.calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      spamScore: 0.2,
      filtered: false,
    });
    expect(quiet.calls.find((c) => c.kind === 'spamSignals')?.value).toBe(14);
    expect(quiet.lines.join('')).not.toContain('does not fit');

    const broken = harness({ ...spammy, config: { 'dm_request.spam_weights': { weights: 1 } } });
    await broken.service.send(ME, { target_id: ADA, note: NOTE }, 'en');
    expect(broken.calls.find((c) => c.kind === 'send')?.value).toMatchObject({
      spamScore: 0.7,
      filtered: true,
    });
    expect(broken.calls.find((c) => c.kind === 'spamSignals')?.value).toBe(30);
    expect(broken.lines.join('')).toContain('dm_request.spam_weights does not fit');
  });

  test('below Gold, a note too long, or a note the filter blocks: refused before anything is written', async () => {
    const free = harness({ entitlements: { 'direct_specs.per_week': 0 } });
    await expect(free.service.send(ME, { target_id: ADA, note: NOTE }, 'en')).rejects.toMatchObject(
      {
        code: 'entitlement',
        details: { entitlement: 'direct_specs.per_week', upsell: 'D15?plan=gold' },
      },
    );
    const short = harness({ config: { 'direct_spec.note_max': 5 } });
    await expect(
      short.service.send(ME, { target_id: ADA, note: NOTE }, 'en'),
    ).rejects.toMatchObject({
      code: 'validation',
    });
    const blocked = harness({ blocked: true });
    await expect(
      blocked.service.send(ME, { target_id: ADA, note: NOTE }, 'en'),
    ).rejects.toMatchObject({
      code: 'safety_filter',
    });
    for (const h of [free, short, blocked])
      expect(h.calls.some((c) => c.kind === 'send')).toBe(false);
  });

  test('each refusal of the function has its answer; a block is a 404, never told', async () => {
    const cases: [SendDirectSpecResult, Record<string, unknown>][] = [
      [{ ok: false, refusal: 'unreachable' }, { code: 'not_found' }],
      [{ ok: false, refusal: 'restricted' }, { code: 'restricted' }],
      // P-1441 (TRX-1216): a paused sender starts no new contact.
      [{ ok: false, refusal: 'profile_paused' }, { code: 'profile_paused' }],
      [{ ok: false, refusal: 'conversation_exists' }, { code: 'conversation_exists' }],
      [
        { ok: false, refusal: 'week_limit', used: 20 },
        { code: 'quota_exhausted', details: { limit: 20, used: 20, upsell: 'D15?plan=gold' } },
      ],
      [
        { ok: false, refusal: 'abroad_limit', used: 2 },
        { code: 'quota_exhausted', details: { limit: 2, used: 2 } },
      ],
      [{ ok: false, refusal: 'prompt_answer_not_found' }, { code: 'validation' }],
    ];
    for (const [result, problem] of cases) {
      const { service, calls } = harness({ send: () => result });
      await expect(
        service.send(ME, { target_id: ADA, note: NOTE, prompt_answer_id: REQ }, 'en'),
      ).rejects.toMatchObject(problem);
      await Promise.resolve();
      expect(calls.some((c) => c.kind === 'publish')).toBe(false);
    }
  });

  test('an unexpected store failure is rethrown without the note; a failed frame does not fail the send', async () => {
    const broken = harness({
      send: () => {
        throw Object.assign(new Error(`Failed query: params: ${NOTE}`), { code: '08006' });
      },
    });
    const error = await broken.service
      .send(ME, { target_id: ADA, note: NOTE }, 'en')
      .catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain(NOTE);
    const quiet = harness({ publishFails: true });
    expect(await quiet.service.send(ME, { target_id: ADA, note: NOTE }, 'en')).toMatchObject({
      id: REQ,
    });
    expect(quiet.lines.join('')).toContain('request frame not published');
    expect(quiet.lines.join('')).not.toContain(NOTE);
  });
});

describe('the requests list', () => {
  test('the page size is dm_request.page_size, read on each call (P-1007)', async () => {
    let size = 3;
    const rows = Array.from({ length: 10 }, (_, i) => inboxRow(i));
    const { service, calls } = harness({ inbox: rows, pageSize: () => size });
    const first = await service.list(ME, { list: 'pending' });
    size = 6;
    const second = await service.list(ME, { list: 'pending' });
    expect([first.items.length, first.has_more, second.items.length]).toEqual([3, true, 6]);
    const limits = calls
      .filter((call) => call.kind === 'inbox')
      .map((call) => (call.value as { limit: number }).limit);
    expect(limits).toEqual([4, 7]);
  });

  test('newest first, a page with its cursor, the sender’s card with a signed photo', async () => {
    const rows = Array.from({ length: REQUESTS_PAGE_SIZE + 1 }, (_, i) => inboxRow(i));
    const { service, calls } = harness({ inbox: rows });
    const page = await service.list(ME, { list: 'pending' });
    expect(page.items).toHaveLength(REQUESTS_PAGE_SIZE);
    expect(page.has_more).toBe(true);
    expect(page.items[0]).toMatchObject({
      id: rows[0]!.id,
      note: NOTE,
      sender: {
        user_id: ADA,
        nickname: 'Ada',
        photo_url: `https://media.test/${M_ADA}`,
        photo_media_id: M_ADA,
        photo_variants: {
          avatar: `https://media.test/${M_ADA}/avatar`,
          card: `https://media.test/${M_ADA}/card`,
          full: `https://media.test/${M_ADA}/full`,
        },
        distance_band: null,
        shared_specs: [],
        active_now: false,
      },
    });
    expect(page.items[1]!.sender.photo_url).toBeNull();
    expect(page.items[1]!.sender.photo_variants).toBeNull();
    const next = await service.list(ME, { list: 'filtered', cursor: page.next_cursor! });
    const last = rows[REQUESTS_PAGE_SIZE - 1]!;
    expect(calls.at(-1)?.value).toEqual({
      list: 'filtered',
      after: { key: last.cursorKey, id: last.id },
      limit: REQUESTS_PAGE_SIZE + 1,
    });
    expect(next.has_more).toBe(false);
    const exact = harness({ inbox: rows.slice(0, REQUESTS_PAGE_SIZE) });
    expect(await exact.service.list(ME, { list: 'pending' })).toMatchObject({
      has_more: false,
      next_cursor: null,
    });
    await expect(service.list(ME, { list: 'pending', cursor: 'not-ours' })).rejects.toMatchObject({
      code: 'validation',
    });
  });

  test('P-1106: a sender photo processed before the named sizes keeps its photo_url, with its media id and null sizes', async () => {
    const { service } = harness({ inbox: [inboxRow(0), inboxRow(1)], legacy: true });
    const page = await service.list(ME, { list: 'pending' });
    expect(page.items[0]!.sender).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: { avatar: null, card: null, full: null },
    });
    expect(page.items[1]!.sender).toMatchObject({
      photo_url: null,
      photo_media_id: null,
      photo_variants: null,
    });
  });
});

describe('answering a request', () => {
  test('accept: chat.full needed; the slot limit passed; the sender told; the fair-use notice past the cap', async () => {
    const { service, calls } = harness({
      entitlements: { 'chat.full': true, 'chat.open_conversations': 20 },
      openedToday: 101,
    });
    expect(await service.accept(ME, REQ)).toEqual({
      conversation_id: CONV,
      notice: { key: 'chat.fair_use' },
    });
    expect(calls.find((c) => c.kind === 'accept')?.value).toBe(20);
    expect(calls.find((c) => c.kind === 'publish')?.value).toEqual({
      userId: ADA,
      type: 'request.updated',
      data: { request_id: REQ, status: 'accepted' },
    });
    const under = harness({ openedToday: 3 });
    expect(await under.service.accept(ME, REQ)).toEqual({ conversation_id: CONV });
    const free = harness({ entitlements: { 'chat.full': false } });
    await expect(free.service.accept(ME, REQ)).rejects.toMatchObject({
      code: 'entitlement',
      details: { entitlement: 'chat.full', upsell: 'D15' },
    });
  });

  test('accept refusals: not found, not pending, and the conversation limit with its upsell', async () => {
    for (const [refusal, code] of [
      ['not_found', 'not_found'],
      ['not_pending', 'not_pending'],
      ['conversation_limit', 'conversation_limit'],
    ] as const) {
      const { service } = harness({ accept: () => ({ ok: false, refusal }) });
      await expect(service.accept(ME, REQ)).rejects.toMatchObject({ code });
    }
  });

  test('decline: the sender told it was declined, both told the conversation closed', async () => {
    const { service, calls } = harness();
    await service.decline(ME, REQ);
    expect(calls.filter((c) => c.kind === 'publish').map((c) => c.value)).toEqual([
      { userId: ADA, type: 'request.updated', data: { request_id: REQ, status: 'declined' } },
      {
        userId: ADA,
        type: 'conversation.closed',
        data: { conversation_id: CONV, reason: 'declined' },
      },
      {
        userId: ME,
        type: 'conversation.closed',
        data: { conversation_id: CONV, reason: 'declined' },
      },
    ]);
    const lost = harness({ context: false });
    await lost.service.decline(ME, REQ);
    expect(lost.calls.some((c) => c.kind === 'publish')).toBe(false);
    const late = harness({ decline: () => ({ ok: false, refusal: 'not_pending' }) });
    await expect(late.service.decline(ME, REQ)).rejects.toMatchObject({ code: 'not_pending' });
    const none = harness({ decline: () => ({ ok: false, refusal: 'not_found' }) });
    await expect(none.service.decline(ME, REQ)).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('the Direct Spec routes', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  const appWith = (wired: boolean, over: Parameters<typeof harness>[0] = {}) => {
    const { service, lines } = harness({ inbox: [inboxRow(0)], ...over });
    const app = createRouter().basePath('/v1');
    const logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
      child: () => logger,
    } as unknown as Logger;
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    mountDirectSpecRoutes(app, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      ...(wired ? { directSpecs: service } : {}),
    });
    return { app, lines };
  };
  const post = (
    app: ReturnType<typeof appWith>['app'],
    path: string,
    body?: unknown,
    key?: string,
  ) =>
    app.request(`/v1${path}`, {
      method: 'POST',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(key ? { 'idempotency-key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  test('send (with and without an Idempotency-Key), list, accept and decline', async () => {
    const { app } = appWith(true);
    const sent = await post(app, '/direct-specs', { target_id: ADA, note: NOTE });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ id: REQ, status: 'pending' });
    const key = crypto.randomUUID();
    expect((await post(app, '/direct-specs', { target_id: ADA, note: NOTE }, key)).status).toBe(
      200,
    );
    expect((await post(app, '/direct-specs', { target_id: ADA, note: NOTE }, key)).status).toBe(
      200,
    );
    const list = await app.request('/v1/requests?list=filtered');
    expect(list.status).toBe(200);
    expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);
    expect(await (await post(app, `/requests/${REQ}/accept`)).json()).toEqual({
      conversation_id: CONV,
    });
    expect((await post(app, `/requests/${REQ}/decline`)).status).toBe(204);
  });

  test('P-1172: accept and decline take an optional Idempotency-Key; a keyed retry gets the first answer', async () => {
    let accepts = 0;
    let declines = 0;
    const { app } = appWith(true, {
      // As the database: once answered, a request is no longer pending.
      accept: () =>
        accepts++ === 0
          ? { ok: true, conversationId: CONV }
          : { ok: false, refusal: 'not_pending' },
      decline: () =>
        declines++ === 0
          ? { ok: true, conversationId: CONV }
          : { ok: false, refusal: 'not_pending' },
    });
    const key = crypto.randomUUID();
    expect((await post(app, `/requests/${REQ}/accept`, undefined, key)).status).toBe(200);
    const again = await post(app, `/requests/${REQ}/accept`, undefined, key);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ conversation_id: CONV });
    expect(accepts).toBe(1);
    // With no key a repeat is refused as before.
    expect((await post(app, `/requests/${REQ}/accept`)).status).toBe(409);
    // The same key on another request is refused, never replayed.
    const other = await post(app, `/requests/${crypto.randomUUID()}/accept`, undefined, key);
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ reason: 'idempotency_key_reused' });

    const declineKey = crypto.randomUUID();
    expect((await post(app, `/requests/${REQ}/decline`, undefined, declineKey)).status).toBe(204);
    expect((await post(app, `/requests/${REQ}/decline`, undefined, declineKey)).status).toBe(204);
    expect(declines).toBe(1);
  });

  test('an empty note never reaches the service; unwired, every route answers 503', async () => {
    const { app } = appWith(true);
    expect((await post(app, '/direct-specs', { target_id: ADA, note: '' })).status).toBe(422);
    const bare = appWith(false).app;
    expect((await post(bare, '/direct-specs', { target_id: ADA, note: NOTE })).status).toBe(503);
    expect((await bare.request('/v1/requests')).status).toBe(503);
    expect((await post(bare, `/requests/${REQ}/accept`)).status).toBe(503);
    expect((await post(bare, `/requests/${REQ}/decline`)).status).toBe(503);
  });
});
