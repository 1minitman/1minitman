import { describe, expect, test } from 'bun:test';
import { createMiddleware } from 'hono/factory';
import type { AdminGuards } from '../../platform/auth/admin';
import { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, problemResponse } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import type { ObjectStorage } from '../../platform/storage';
import type { MediaRule6 } from './domain/media';
import {
  cmsKindLimits,
  cmsMediaKey,
  createCmsMediaService,
  mediaIssues,
  mountCmsMediaAdminRoutes,
  REFUSED_MEDIA_KINDS,
  type CmsMediaService,
} from './index';

// MOD-15-API-05 (P-0769; TRX-544; rules 6 and 15): the media library's rules, the service's
// refusals that come before anything is stored (GAP-MOD15-27's kinds, a type with no signature,
// the size, rule 6, unset limits), and the routes over stub guards and a recording service. The
// database, the audit rows and the complete check are media.integration.test.ts's.

const ADMIN = '00000000-0000-7000-8000-0000000000a1';
const ID = '00000000-0000-7000-8000-0000000000e5';
const REASON = 'Adding the launch hero illustration';
const SHA = 'a'.repeat(64);

const LIMITS: Record<string, unknown> = {
  'cms.media.mime_types': {
    image: ['image/jpeg', 'image/png', 'image/webp'],
    illustration: ['image/png'],
    video: ['video/mp4'],
    document: ['application/pdf', 'application/msword'],
  },
  'cms.media.max_bytes': { image: 1000, illustration: 1000, video: 1000, document: 1000 },
  'media.upload.url_ttl_seconds': 600,
};

describe('the media library rules (P-0769)', () => {
  test('a kind’s limits: lower-case types and a whole positive size, else none', () => {
    const types = LIMITS['cms.media.mime_types'];
    const sizes = LIMITS['cms.media.max_bytes'];
    expect(cmsKindLimits(types, sizes, 'image')).toEqual({
      mimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
      maxBytes: 1000,
    });
    expect(cmsKindLimits(types, sizes, 'svg')).toBeNull();
    expect(cmsKindLimits({ image: ['Image/PNG'] }, { image: 10 }, 'image')).toBeNull();
    expect(cmsKindLimits({ image: [] }, { image: 10 }, 'image')).toBeNull();
    expect(cmsKindLimits({ image: ['image/png'] }, { image: 1.5 }, 'image')).toBeNull();
    expect(cmsKindLimits(null, sizes, 'image')).toBeNull();
  });

  test('GAP-MOD15-27: SVG, font and zip are refused until the media job checks them', () => {
    expect([...REFUSED_MEDIA_KINDS].sort()).toEqual(['font', 'svg', 'zip']);
  });

  test('rule 6: alt text unless decorative, a licence reference, consent, a release', () => {
    const base: MediaRule6 = {
      kind: 'image',
      alt_text_key: 'alt.hero',
      decorative: false,
      licence: 'owned',
      licence_url: null,
      licence_ref: 'LOG-1',
      consent_ref: null,
      model_release_ref: null,
      is_real_member_or_model: false,
    };
    const reasons = (over: Partial<MediaRule6>) =>
      mediaIssues({ ...base, ...over }).map((i) => [i.path, i.code]);
    expect(reasons({})).toEqual([]);
    expect(reasons({ alt_text_key: null })).toEqual([['alt_text_key', 'required']]);
    expect(reasons({ alt_text_key: null, decorative: true })).toEqual([]);
    expect(reasons({ kind: 'video', alt_text_key: null })).toEqual([]);
    expect(reasons({ licence_ref: null })).toEqual([['licence_ref', 'required']]);
    expect(reasons({ licence_ref: null, licence_url: 'https://x.test/l' })).toEqual([]);
    expect(reasons({ is_real_member_or_model: true })).toEqual([['consent_ref', 'required']]);
    expect(reasons({ licence: 'model_release' })).toEqual([['model_release_ref', 'required']]);
    // GAP-MOD15-28: a model under another licence is not refused yet.
    expect(reasons({ is_real_member_or_model: true, consent_ref: 'C-1' })).toEqual([]);
  });

  test('rule 15: every key is the API’s own, under cms/', () => {
    expect(cmsMediaKey(ID, 'hero.png')).toBe(`cms/${ID}/hero.png`);
  });
});

describe('the upload’s refusals before anything is stored', () => {
  /** A service whose database and storage must never be reached by these refusals. */
  const service = (config: Record<string, unknown> = LIMITS, storage = true) =>
    createCmsMediaService({
      database: new Proxy(
        {},
        {
          get: () => {
            throw new Error('the database was reached');
          },
        },
      ) as never,
      config: { get: (key: string) => Promise.resolve(config[key] ?? null) } as never,
      ...(storage ? { storage: {} as ObjectStorage } : {}),
      logger: createLogger('error'),
    });
  const context = { actorKind: 'admin', adminId: ADMIN } as never;
  const upload = (over: Record<string, unknown> = {}, config?: Record<string, unknown>) =>
    service(config)
      .upload(context, {
        kind: 'image',
        mime_type: 'image/png',
        bytes: 100,
        sha256: SHA,
        file_name: 'hero.png',
        alt_text_key: 'alt.hero',
        licence: 'owned',
        licence_ref: 'LOG-1',
        ...over,
      } as never)
      .then(
        () => 'stored',
        (error: unknown) =>
          error instanceof ProblemError ? `${error.status} ${String(error.code)}` : 'thrown',
      );

  test('415 for SVG, font and zip (GAP-MOD15-27), and for a type not listed or with no signature', async () => {
    for (const kind of ['svg', 'font', 'zip']) {
      expect({ kind, outcome: await upload({ kind, mime_type: 'image/svg+xml' }) }).toEqual({
        kind,
        outcome: '415 unsupported_media_type',
      });
    }
    expect(await upload({ mime_type: 'image/gif' })).toBe('415 unsupported_media_type');
    // Listed by an admin, but with no known signature: fails closed.
    expect(await upload({ kind: 'document', mime_type: 'application/msword' })).toBe(
      '415 unsupported_media_type',
    );
  });

  test('413 over the kind’s size; 422 on rule 6; 503 while the limits are unset', async () => {
    expect(await upload({ bytes: 1001 })).toBe('413 payload_too_large');
    expect(await upload({ alt_text_key: null })).toBe('422 validation');
    expect(await upload({ licence_ref: null })).toBe('422 validation');
    expect(await upload({ is_real_member_or_model: true })).toBe('422 validation');
    expect(await upload({}, { 'cms.media.max_bytes': LIMITS['cms.media.max_bytes'] })).toBe(
      '503 dependency_unavailable',
    );
  });
});

describe('the media routes', () => {
  const guarded: string[] = [];
  const guards: AdminGuards = {
    requireAdmin: (permission) =>
      createMiddleware<AppEnv>(async (c, next) => {
        guarded.push(permission);
        if (c.req.header('x-test-deny') === permission) return problemResponse(c, 'permission');
        c.set('admin', { adminId: ADMIN, sessionId: 's' });
        await next();
      }),
    requireAdminSession: () => createMiddleware<AppEnv>((_c, next) => next()),
  };

  const item = {
    id: ID,
    kind: 'image',
    mime_type: 'image/png',
    bytes: 100,
    width: null,
    height: null,
    alt_text_key: 'alt.hero',
    decorative: false,
    caption_key: null,
    credit: null,
    source_url: null,
    licence: 'owned',
    licence_url: null,
    licence_ref: 'LOG-1',
    consent_ref: null,
    model_release_ref: null,
    is_real_member_or_model: false,
    focal_point: null,
    dark_variant_id: null,
    renditions: [],
    internal_only: false,
    expires_at: null,
    archived_at: null,
    status: 'ready',
    processed_at: null,
    processing_attempts: 3,
    last_error: 'transcode_failed',
    version: 2,
    etag: '2',
    uploaded_by: ADMIN,
    created_at: '2026-12-22T10:00:00.000Z',
    updated_at: '2026-12-22T10:00:00.000Z',
    usage_count: 0,
  };

  const recording = () => {
    const calls: unknown[][] = [];
    const service: CmsMediaService = {
      upload: (...args) => {
        calls.push(['upload', ...args]);
        return Promise.resolve({
          media_id: ID,
          url: 'https://put.example.test/x',
          headers: { 'Content-Type': 'image/png' },
          expires_at: '2026-12-22T10:10:00.000Z',
        });
      },
      reprocess: (...args) => {
        calls.push(['reprocess', ...args]);
        return Promise.resolve(item);
      },
      complete: (...args) => {
        calls.push(['complete', ...args]);
        return Promise.resolve(item);
      },
      list: (query) => {
        calls.push(['list', query]);
        return Promise.resolve({ items: [item], nextCursor: null });
      },
      read: (id) => {
        calls.push(['read', id]);
        return Promise.resolve({ ...item, usage: [] });
      },
      patch: (...args) => {
        calls.push(['patch', ...args]);
        return Promise.resolve({ ...item, version: 3, etag: '3' });
      },
    };
    return { calls, service };
  };

  const appWith = (media?: CmsMediaService) => {
    const app = createRouter();
    app.use('*', requestContext(createLogger('error')));
    app.onError(errorHandler);
    const admin = createRouter().basePath('/admin/v1') as Router;
    mountCmsMediaAdminRoutes(admin, {
      guards,
      idempotency: createMemoryIdempotencyStore(),
      ...(media ? { media } : {}),
    });
    app.route('/', admin);
    return app as unknown as Router;
  };
  const send = (
    app: Router,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/admin/v1${path}`, {
      method,
      headers: {
        ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const uploadBody = {
    kind: 'image',
    mime_type: 'image/png',
    bytes: 100,
    sha256: SHA,
    file_name: 'hero.png',
    alt_text_key: 'alt.hero',
    licence: 'owned',
    licence_ref: 'LOG-1',
    reason: REASON,
  };

  test('each route is guarded by content.manage; the service gets the reason as audit context', async () => {
    guarded.length = 0;
    const { calls, service } = recording();
    const app = appWith(service);
    expect((await send(app, 'POST', '/cms/media/upload-url', uploadBody)).status).toBe(201);
    const completed = await send(app, 'POST', `/cms/media/${ID}/complete`, { reason: REASON });
    expect(completed.status).toBe(200);
    expect(completed.headers.get('etag')).toBe('"2"');
    // P-0857 (TRX-631): an item the job gave up on goes back in its queue.
    const requeued = await send(app, 'POST', `/cms/media/${ID}/reprocess`, { reason: REASON });
    expect(requeued.status).toBe(200);
    expect(requeued.headers.get('etag')).toBe('"2"');
    expect(await requeued.json()).toMatchObject({
      processing_attempts: 3,
      last_error: 'transcode_failed',
    });
    expect((await send(app, 'GET', '/cms/media?kind=image&archived=false')).status).toBe(200);
    expect((await send(app, 'GET', `/cms/media/${ID}`)).status).toBe(200);
    const patched = await send(
      app,
      'PATCH',
      `/cms/media/${ID}`,
      { credit: 'Studio', reason: REASON },
      { 'if-match': '"2"' },
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get('etag')).toBe('"3"');
    expect(new Set(guarded)).toEqual(new Set(['content.manage']));
    const [, context, input] = calls[0] as [string, { reason: string }, Record<string, unknown>];
    expect(context.reason).toBe(REASON);
    expect(input).not.toHaveProperty('reason');
    expect(calls.find((c) => c[0] === 'list')![1]).toEqual({
      limit: expect.any(Number),
      after: undefined,
      kind: 'image',
      archived: false,
    });
    expect(calls.find((c) => c[0] === 'patch')!.slice(2)).toEqual([ID, '2', { credit: 'Studio' }]);
    expect(calls.find((c) => c[0] === 'reprocess')![2]).toBe(ID);
  });

  test('a write needs a reason and an Idempotency-Key; an edit needs If-Match; no field outside the contract', async () => {
    const app = appWith(recording().service);
    const { reason: _reason, ...noReason } = uploadBody;
    expect((await send(app, 'POST', '/cms/media/upload-url', noReason)).status).toBe(422);
    const noKey = await app.request('/admin/v1/cms/media/upload-url', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(uploadBody),
    });
    // 400 `idempotency_key_required`; a missing If-Match is 428.
    expect(noKey.status).toBe(400);
    expect(
      (await send(app, 'PATCH', `/cms/media/${ID}`, { credit: 'x', reason: REASON })).status,
    ).toBe(428);
    // Rule 15: no key, member media id or status can be named; the API makes the key.
    for (const extra of [{ storage_key: 'u/x/y' }, { media_id: ID }, { status: 'ready' }]) {
      expect(
        (await send(app, 'POST', '/cms/media/upload-url', { ...uploadBody, ...extra })).status,
      ).toBe(422);
    }
    expect(
      (await send(app, 'POST', '/cms/media/upload-url', { ...uploadBody, file_name: '../x' }))
        .status,
    ).toBe(422);
    expect((await send(app, 'GET', '/cms/media?cursor=bm9wZQ')).status).toBe(422);
    const other = Buffer.from(JSON.stringify({ l: 'redirects', v: ['x', ID] })).toString(
      'base64url',
    );
    expect((await send(app, 'GET', `/cms/media?cursor=${other}`)).status).toBe(422);
  });

  test('a list cursor carries the last item’s time and id back to the service', async () => {
    const { calls, service } = recording();
    const app = appWith(service);
    const at = '2026-12-22T10:00:00.000Z';
    const cursor = Buffer.from(JSON.stringify({ l: 'media', v: [at, ID] })).toString('base64url');
    const res = await send(
      app,
      'GET',
      `/cms/media?cursor=${cursor}&licence=owned&status=ready&archived=true&expiring_before=2027-01-01T00:00:00Z`,
    );
    expect(res.status).toBe(200);
    expect(calls.find((c) => c[0] === 'list')![1]).toEqual({
      limit: expect.any(Number),
      after: { createdAt: at, id: ID },
      licence: 'owned',
      status: 'ready',
      archived: true,
      expiringBefore: '2027-01-01T00:00:00Z',
    });
  });

  test('without the service every route answers 503 after its guard; a denied permission is 403', async () => {
    const app = appWith();
    expect((await send(app, 'POST', '/cms/media/upload-url', uploadBody)).status).toBe(503);
    expect((await send(app, 'GET', '/cms/media')).status).toBe(503);
    expect(
      (
        await send(app, 'GET', '/cms/media', undefined, {
          'x-test-deny': 'content.manage',
        })
      ).status,
    ).toBe(403);
  });
});
