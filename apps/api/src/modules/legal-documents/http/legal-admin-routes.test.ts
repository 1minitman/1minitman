import { describe, expect, test } from 'bun:test';
import {
  createAdminGuards,
  type AdminAuthPorts,
  type AdminCheck,
  type AdminPrincipal,
} from '../../../platform/auth';
import { requestContext } from '../../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../../platform/http/problem';
import { createRouter } from '../../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../../platform/idempotency';
import { createLogger } from '../../../platform/logger';
import type { ApprovalEngine, AuditContext } from '../../admin-access';
import type { LegalPatch, LegalRepository, LegalRow, Result } from '../application/ports';
import { LEGAL_PUBLISH_ACTION } from '../infrastructure/legal-publish-executor';
import { mountLegalAdminRoutes } from './legal-admin-routes';

// MOD-16-API-01, route level: `/admin/v1/legal` behind the real admin guard over fake ports, a
// fake repository and a fake approval engine. The database side (and rules 1–9 and 23 end to end)
// is in legal-admin.integration.test.ts.

const ADMIN: AdminPrincipal = {
  adminId: '0190a8a4-0000-7000-8000-0000000000b1',
  sessionId: '0190a8a4-0000-7000-8000-0000000000b2',
};
const ID = '0190a8a4-0000-7000-8000-00000000d001';
const REASON = 'Annual legal refresh';

const row = (over: Partial<LegalRow> = {}): LegalRow => ({
  id: ID,
  kind: 'terms',
  locale: 'en',
  version: '2.0',
  title: 'Terms',
  short_version_md: 'Short',
  body_md: 'Body',
  is_material_change: false,
  status: 'draft',
  published_at: null,
  effective_at: null,
  reaccept_from: null,
  approved_by: null,
  approved_at: null,
  published_by: null,
  change_summary: null,
  counsel_review_ref: null,
  fallback_to_en: false,
  native_reviewed_by: null,
  native_reviewed_at: null,
  updated_by: ADMIN.adminId,
  created_at: '2026-12-15T10:00:00.000Z',
  updated_at: '2026-12-15T10:00:00.000Z',
  etag: '1765792800000000',
  ...over,
});

interface Calls {
  list: unknown[];
  create: { context: AuditContext; values: unknown }[];
  update: { id: string; expected: string; changes: LegalPatch; context: AuditContext }[];
  diff: [string, string | undefined][];
  nativeReview: { context: AuditContext; id: string }[];
  acceptance: string[];
  approvals: { actor: unknown; input: Record<string, unknown> }[];
}

const harness = (
  options: {
    held?: string[];
    reauth?: boolean;
    repo?: Partial<LegalRepository>;
    approval?: Awaited<ReturnType<ApprovalEngine['request']>>;
    wired?: boolean;
  } = {},
) => {
  const held = new Set(
    options.held ?? ['content.manage', 'content.review', 'legal.publish', 'privacy.requests'],
  );
  const allow: AdminCheck = () => Promise.resolve({ allow: true });
  const ports: AdminAuthPorts = {
    session: (request) =>
      Promise.resolve(
        request.headers.get('cookie') === 'mm_admin=good'
          ? { allow: true, principal: ADMIN }
          : { allow: false, code: 'unauthenticated' },
      ),
    status: allow,
    permission: ({ permission }) =>
      Promise.resolve(
        held.has(permission)
          ? { allow: true }
          : { allow: false, code: 'permission', details: { permission } },
      ),
    scope: allow,
    ip: allow,
    // `privacy.requests` and `legal.publish` need a fresh step-up ([SQL] seed).
    // P-1042: the reason check is the guard's own (pipeline-ports); these tests cover the routes.
    reason: () => Promise.resolve({ allow: true as const }),
    reauth: ({ permission }) =>
      Promise.resolve(
        options.reauth === false &&
          permission !== 'analytics.read' &&
          permission !== 'content.manage'
          ? { allow: false, code: 'reauth_required', details: { permission } }
          : { allow: true },
      ),
  };
  const calls: Calls = {
    list: [],
    create: [],
    update: [],
    diff: [],
    nativeReview: [],
    acceptance: [],
    approvals: [],
  };
  const repository: LegalRepository = {
    list: (query) => {
      calls.list.push(query);
      return Promise.resolve({
        items: [row()],
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      });
    },
    create: (context, values) => {
      calls.create.push({ context, values });
      return Promise.resolve({ ok: true, value: row() } as Result<LegalRow>);
    },
    update: (context, id, expected, changes) => {
      calls.update.push({ context, id, expected, changes });
      return Promise.resolve({
        ok: true,
        value: row({ title: 'New', etag: '2' }),
      } as Result<LegalRow>);
    },
    nativeReview: (context, id) => {
      calls.nativeReview.push({ context, id });
      return Promise.resolve({
        ok: true,
        value: row({
          locale: 'pcm',
          native_reviewed_by: ADMIN.adminId,
          native_reviewed_at: '2026-12-15T11:00:00.000Z',
          etag: '3',
        }),
      } as Result<LegalRow>);
    },
    diff: (id, against) => {
      calls.diff.push([id, against]);
      return Promise.resolve({
        ok: true,
        value: { id, against: null, fields: [], settings: [], summary: 'No change' },
      });
    },
    acceptance: (id) => {
      calls.acceptance.push(id);
      return Promise.resolve({
        ok: true,
        value: {
          id,
          kind: 'terms',
          version: '2.0',
          must_accept: 3,
          accepted: 1,
          not_yet: 2,
          by_country: [{ country: 'NG', must_accept: 3, accepted: 1, not_yet: 2 }],
          by_platform: [{ platform: 'ios', accepted: 1 }],
          daily: [{ date: '2026-12-15', accepted: 1 }],
        },
      });
    },
    ...options.repo,
  };
  const approvals: Pick<ApprovalEngine, 'request'> = {
    request: (actor, input) => {
      calls.approvals.push({ actor, input });
      return Promise.resolve(
        options.approval ?? {
          ok: true,
          approvalId: '0190a8a4-0000-7000-8000-00000000a001',
          expiresAt: new Date('2026-12-16T10:00:00.000Z'),
        },
      );
    },
  };
  const app = createRouter().basePath('/admin/v1');
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  mountLegalAdminRoutes(app, {
    guards: createAdminGuards(ports),
    idempotency: createMemoryIdempotencyStore(),
    ...(options.wired === false ? {} : { repository, approvals }),
  });
  const call = (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        cookie: 'mm_admin=good',
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { call, calls };
};

const problem = async (res: Response) => (await res.json()) as Record<string, unknown>;

describe('GET /legal', () => {
  test('lists versions with filters under content.manage', async () => {
    const h = harness();
    const res = await h.call('GET', '/legal?kind=terms&locale=fr&limit=25');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: LegalRow[] }).items[0]!.etag).toBe('1765792800000000');
    expect(h.calls.list[0]).toMatchObject({
      kind: 'terms',
      locale: 'fr',
      limit: 25,
      sort: 'created_at:desc',
    });
    await h.call('GET', '/legal');
    expect(h.calls.list[1]).not.toHaveProperty('kind');
    expect(h.calls.list[1]).not.toHaveProperty('locale');
    expect((await h.call('GET', '/legal?kind=nonsense')).status).toBe(422);
  });

  test('without content.manage: 403 permission; without a session: 401', async () => {
    const h = harness({ held: ['legal.publish'] });
    const res = await h.call('GET', '/legal');
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({
      reason: 'permission',
      permission: 'content.manage',
    });
    expect((await h.call('GET', '/legal', undefined, { cookie: '' })).status).toBe(401);
  });
});

describe('POST /legal', () => {
  const body = {
    kind: 'terms',
    locale: 'en',
    version: '2.0',
    title: 'Terms',
    short_version_md: 'Short',
    body_md: 'Body',
    reason: REASON,
  };

  test('creates a draft: 201 with its ETag, the reason in the audit context', async () => {
    const h = harness();
    const res = await h.call('POST', '/legal', body);
    expect(res.status).toBe(201);
    expect(res.headers.get('etag')).toBe('"1765792800000000"');
    expect(h.calls.create[0]!.values).not.toHaveProperty('reason');
    expect(h.calls.create[0]!.context).toMatchObject({
      actorKind: 'admin',
      adminId: ADMIN.adminId,
      permissionKey: 'content.manage',
      reason: REASON,
    });
  });

  test('rule 2 and the schema: 601 characters of short version, a bad version, no reason: 422', async () => {
    const h = harness();
    const long = await h.call('POST', '/legal', { ...body, short_version_md: 'x'.repeat(601) });
    expect(long.status).toBe(422);
    expect(await problem(long)).toMatchObject({
      errors: [{ path: 'short_version_md', code: 'too_long' }],
    });
    expect(
      (await h.call('POST', '/legal', { ...body, short_version_md: 'x'.repeat(600) })).status,
    ).toBe(201);
    expect((await h.call('POST', '/legal', { ...body, version: '2' })).status).toBe(422);
    expect(
      (await h.call('POST', '/legal', { ...body, change_summary: 'x'.repeat(1001) })).status,
    ).toBe(422);
    const { reason: _reason, ...noReason } = body;
    expect((await h.call('POST', '/legal', noReason)).status).toBe(422);
    expect((await h.call('POST', '/legal', { ...body, status: 'published' })).status).toBe(422);
  });

  test('a refusal of the store is answered as its problem', async () => {
    const h = harness({
      repo: {
        create: () =>
          Promise.resolve({ ok: false, code: 'duplicate', details: { detail: 'taken' } }),
      },
    });
    const res = await h.call('POST', '/legal', body);
    expect(res.status).toBe(409);
    expect(await problem(res)).toMatchObject({ reason: 'duplicate', detail: 'taken' });
  });

  test('needs an Idempotency-Key', async () => {
    const h = harness();
    const res = await h.call('POST', '/legal', body, { 'idempotency-key': '' });
    expect(res.status).toBe(400);
  });
});

describe('PATCH /legal/{id}', () => {
  test('edits a draft with If-Match: 200 and the new ETag', async () => {
    const h = harness();
    const res = await h.call(
      'PATCH',
      `/legal/${ID.toUpperCase()}`,
      { title: 'New', effective_at: null, reason: REASON },
      { 'if-match': '"1765792800000000"' },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"2"');
    expect(h.calls.update[0]).toMatchObject({
      id: ID,
      expected: '1765792800000000',
      changes: { title: 'New', effective_at: null },
    });
  });

  test('without If-Match: 428; nothing to change: 422', async () => {
    const h = harness();
    expect((await h.call('PATCH', `/legal/${ID}`, { title: 'New', reason: REASON })).status).toBe(
      428,
    );
    const empty = await h.call('PATCH', `/legal/${ID}`, { reason: REASON }, { 'if-match': '"1"' });
    expect(empty.status).toBe(422);
    expect(h.calls.update).toHaveLength(0);
  });

  test('rule 1: the store refuses a published row with 409 already_published', async () => {
    const h = harness({
      repo: {
        update: () => Promise.resolve({ ok: false, code: 'already_published' } as Result<LegalRow>),
      },
    });
    const res = await h.call(
      'PATCH',
      `/legal/${ID}`,
      { title: 'x', reason: REASON },
      { 'if-match': '"1"' },
    );
    expect(res.status).toBe(409);
    expect(await problem(res)).toMatchObject({ reason: 'already_published' });
  });
});

describe('POST /legal/{id}/native-review (MOD-16-API-01b; GAP-MOD16-18)', () => {
  test('rule 6: records the review under content.review: 200, the new ETag, the reason audited', async () => {
    const h = harness({ held: ['content.review'] });
    const res = await h.call('POST', `/legal/${ID.toUpperCase()}/native-review`, {
      reason: REASON,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBe('"3"');
    expect(await res.json()).toMatchObject({
      native_reviewed_by: ADMIN.adminId,
      native_reviewed_at: '2026-12-15T11:00:00.000Z',
    });
    expect(h.calls.nativeReview[0]).toMatchObject({
      id: ID,
      context: {
        actorKind: 'admin',
        adminId: ADMIN.adminId,
        permissionKey: 'content.review',
        reason: REASON,
      },
    });
  });

  test('without content.review 403; no reason or an extra field 422; no Idempotency-Key 400', async () => {
    const h = harness({ held: ['content.manage', 'legal.publish'] });
    const res = await h.call('POST', `/legal/${ID}/native-review`, { reason: REASON });
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({
      reason: 'permission',
      permission: 'content.review',
    });
    const ok = harness();
    expect((await ok.call('POST', `/legal/${ID}/native-review`, {})).status).toBe(422);
    expect(
      (await ok.call('POST', `/legal/${ID}/native-review`, { reason: REASON, locale: 'fr' }))
        .status,
    ).toBe(422);
    expect(
      (
        await ok.call(
          'POST',
          `/legal/${ID}/native-review`,
          { reason: REASON },
          { 'idempotency-key': '' },
        )
      ).status,
    ).toBe(400);
    expect(ok.calls.nativeReview).toHaveLength(0);
  });

  test('a refusal of the store is answered as its problem (en, not a draft, published, missing)', async () => {
    for (const [code, status] of [
      ['illegal_state', 409],
      ['already_published', 409],
      ['not_found', 404],
    ] as const) {
      const h = harness({
        repo: { nativeReview: () => Promise.resolve({ ok: false, code } as Result<LegalRow>) },
      });
      const res = await h.call('POST', `/legal/${ID}/native-review`, { reason: REASON });
      expect(res.status).toBe(status);
      expect(await problem(res)).toMatchObject({ reason: code });
    }
  });
});

describe('GET /legal/{id}/diff', () => {
  test('passes the id and the other version', async () => {
    const h = harness();
    const other = '0190a8a4-0000-7000-8000-00000000d002';
    expect((await h.call('GET', `/legal/${ID}/diff?against=${other.toUpperCase()}`)).status).toBe(
      200,
    );
    expect((await h.call('GET', `/legal/${ID}/diff`)).status).toBe(200);
    expect(h.calls.diff).toEqual([
      [ID, other],
      [ID, undefined],
    ]);
    expect((await h.call('GET', `/legal/${ID}/diff?against=nope`)).status).toBe(422);
  });

  test('a refusal is answered as its problem', async () => {
    const h = harness({ repo: { diff: () => Promise.resolve({ ok: false, code: 'not_found' }) } });
    expect((await h.call('GET', `/legal/${ID}/diff`)).status).toBe(404);
  });
});

describe('POST /legal/{id}/publish', () => {
  test('rule 3: files a legal.publish approval request and answers 202', async () => {
    const h = harness();
    const approver = '0190a8a4-0000-7000-8000-0000000000c1';
    const res = await h.call(
      'POST',
      `/legal/${ID.toUpperCase()}/publish`,
      { reason: REASON, approver_id: approver },
      { 'user-agent': 'Console/1', 'cf-connecting-ip': '203.0.113.9' },
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      approval_id: '0190a8a4-0000-7000-8000-00000000a001',
      status: 'pending',
      expires_at: '2026-12-16T10:00:00.000Z',
    });
    expect(h.calls.approvals[0]!.input).toEqual({
      action: LEGAL_PUBLISH_ACTION,
      targetId: ID,
      change: { status: 'published' },
      reason: REASON,
      approverId: approver,
    });
    expect(h.calls.approvals[0]!.actor).toMatchObject({
      adminId: ADMIN.adminId,
      sessionId: ADMIN.sessionId,
      caller: { userAgent: 'Console/1' },
    });
    await h.call('POST', `/legal/${ID}/publish`, { reason: REASON });
    expect(h.calls.approvals[1]!.input).not.toHaveProperty('approverId');
  });

  test('rule 3: without legal.publish 403; without a fresh step-up 403 reauth_required', async () => {
    const without = harness({ held: ['content.manage'] });
    const res = await without.call('POST', `/legal/${ID}/publish`, { reason: REASON });
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({ reason: 'permission', permission: 'legal.publish' });
    const stale = harness({ reauth: false });
    const again = await stale.call('POST', `/legal/${ID}/publish`, { reason: REASON });
    expect(again.status).toBe(403);
    expect(await problem(again)).toMatchObject({ reason: 'reauth_required' });
    expect(stale.calls.approvals).toHaveLength(0);
  });

  test("the engine's refusal is the answer (a rule of the executor, the requester's own)", async () => {
    const h = harness({
      approval: {
        ok: false,
        code: 'validation',
        details: { errors: [{ path: 'counsel_review_ref', code: 'required', message: 'x' }] },
      },
    });
    const res = await h.call('POST', `/legal/${ID}/publish`, { reason: REASON });
    expect(res.status).toBe(422);
    expect(await problem(res)).toMatchObject({ errors: [{ path: 'counsel_review_ref' }] });
    expect((await h.call('POST', `/legal/${ID}/publish`, { reason: 'x' })).status).toBe(422);
  });
});

describe('GET /legal/{id}/acceptance', () => {
  test('privacy.requests or analytics.read: counts only', async () => {
    const privacy = harness({ held: ['privacy.requests'] });
    const res = await privacy.call('GET', `/legal/${ID}/acceptance`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ must_accept: 3, accepted: 1, not_yet: 2 });
    expect(JSON.stringify(body)).not.toContain('user_id');
    const analyst = harness({ held: ['analytics.read'] });
    expect((await analyst.call('GET', `/legal/${ID}/acceptance`)).status).toBe(200);
    // analytics.read needs no step-up, so a stale session still reads with it.
    const staleAnalyst = harness({ held: ['analytics.read'], reauth: false });
    expect((await staleAnalyst.call('GET', `/legal/${ID}/acceptance`)).status).toBe(200);
  });

  test('neither permission: 403 naming privacy.requests; privacy.requests without step-up: reauth', async () => {
    const neither = harness({ held: ['content.manage'] });
    const res = await neither.call('GET', `/legal/${ID}/acceptance`);
    expect(res.status).toBe(403);
    expect(await problem(res)).toMatchObject({
      reason: 'permission',
      permission: 'privacy.requests',
    });
    const stale = harness({ held: ['privacy.requests'], reauth: false });
    const again = await stale.call('GET', `/legal/${ID}/acceptance`);
    expect(again.status).toBe(403);
    expect(await problem(again)).toMatchObject({ reason: 'reauth_required' });
  });

  test('a refusal is answered as its problem', async () => {
    const h = harness({
      repo: { acceptance: () => Promise.resolve({ ok: false, code: 'illegal_state' }) },
    });
    expect((await h.call('GET', `/legal/${ID}/acceptance`)).status).toBe(409);
  });
});

describe('unwired', () => {
  test('every route answers 503 after its guard', async () => {
    const h = harness({ wired: false });
    expect((await h.call('GET', '/legal')).status).toBe(503);
    expect(
      (
        await h.call('POST', '/legal', {
          kind: 'terms',
          locale: 'en',
          version: '1.0',
          title: 'T',
          short_version_md: 'S',
          body_md: 'B',
          reason: REASON,
        })
      ).status,
    ).toBe(503);
    expect(
      (await h.call('PATCH', `/legal/${ID}`, { title: 'x', reason: REASON }, { 'if-match': '"1"' }))
        .status,
    ).toBe(503);
    expect((await h.call('GET', `/legal/${ID}/diff`)).status).toBe(503);
    expect((await h.call('POST', `/legal/${ID}/native-review`, { reason: REASON })).status).toBe(
      503,
    );
    expect((await h.call('POST', `/legal/${ID}/publish`, { reason: REASON })).status).toBe(503);
    expect((await h.call('GET', `/legal/${ID}/acceptance`)).status).toBe(503);
  });
});
