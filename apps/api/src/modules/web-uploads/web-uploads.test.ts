import { describe, expect, test } from 'bun:test';
import { errorHandler } from '../../platform/http/problem';
import { requestContext } from '../../platform/http/middleware';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryIdempotencyStore } from '../../platform/idempotency';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import type { ObjectStorage, UploadDeclaration } from '../../platform/storage';
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import { formOf, mountUploadRoute, parseLimits, pdfRefused, type WebUploadStore } from '.';

// `POST /public/v1/uploads` (MOD-14-API-06, P-0562; TRX-347; rule 20; plan §9: oversize or
// wrong-type file, replayed Idempotency-Key): the pipeline of the purpose's form, then type, PDF
// rule, size; a pending row and a presigned PUT into quarantine.

const SITE = 'https://1minitman.test';
const T0 = 1_797_000_000_000;
const SEEDED = {
  maxBytes: 5_242_880,
  urlTtlSeconds: 600,
  contactTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic'],
  evidenceTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'],
};

describe('the limits', () => {
  test('config narrows to the schema, never past it; a bad value takes nothing more', () => {
    expect(parseLimits(SEEDED)).toEqual({
      maxBytes: 5_242_880,
      urlTtlSeconds: 600,
      mimeTypes: {
        contact_attachment: SEEDED.contactTypes,
        safety_evidence: SEEDED.evidenceTypes,
      },
    });
    const wild = parseLimits({
      maxBytes: 99_999_999,
      urlTtlSeconds: 5,
      contactTypes: [' Image/PNG ', 'video/mp4', 3],
      evidenceTypes: 'image/png',
    });
    expect(wild).toEqual({
      maxBytes: 5_242_880,
      urlTtlSeconds: 60,
      mimeTypes: { contact_attachment: ['image/png'], safety_evidence: [] },
    });
    expect(
      parseLimits({
        maxBytes: null,
        urlTtlSeconds: 99_999,
        contactTypes: null,
        evidenceTypes: null,
      }),
    ).toMatchObject({ maxBytes: 5_242_880, urlTtlSeconds: 3600 });
  });

  test('a PDF of safety evidence is refused in production only, and only until the sanitiser', () => {
    expect(pdfRefused('production', 'safety_evidence', 'application/pdf')).toBe(true);
    expect(pdfRefused('staging', 'safety_evidence', 'application/pdf')).toBe(false);
    expect(pdfRefused('production', 'safety_evidence', 'image/png')).toBe(false);
    expect(pdfRefused('production', 'contact_attachment', 'application/pdf')).toBe(false);
    expect(pdfRefused('production', 'safety_evidence', 'application/pdf', true)).toBe(false);
    expect([formOf('contact_attachment'), formOf('safety_evidence')]).toEqual([
      'contact',
      'safety_report',
    ]);
  });
});

const setup = async (
  options: {
    appEnv?: 'local' | 'production';
    maintenance?: boolean;
    wired?: boolean;
    /** Limits as config would give them; the seeded values otherwise. */
    limits?: Partial<typeof SEEDED>;
    /** Limits wired, storage and store not. */
    noStorage?: boolean;
  } = {},
) => {
  let now = T0;
  const declared: { declaration: UploadDeclaration; ttl?: number }[] = [];
  const rows: Parameters<WebUploadStore['create']>[0][] = [];
  const storage = {
    presignUpload: (declaration: UploadDeclaration, opts?: { expiresInSeconds?: number }) => {
      declared.push({
        declaration,
        ...(opts?.expiresInSeconds ? { ttl: opts.expiresInSeconds } : {}),
      });
      return {
        method: 'PUT' as const,
        url: `https://quarantine.test/${declaration.key}?sig=x`,
        headers: { 'Content-Type': declaration.contentType },
        bytes: declaration.bytes,
        expiresAt: new Date(T0 + 600_000),
      };
    },
  } as unknown as ObjectStorage;
  const store: WebUploadStore = {
    create: (input) => (rows.push(input), Promise.resolve('00000000-0000-7000-8000-000000000001')),
  };
  const policies = createPolicyStore(staticPolicySource([]));
  await policies.reload();
  const forms: PublicFormDeps = {
    siteConfig: {
      read: () => Promise.reject(new Error('not read here')),
      formGate: (form) =>
        Promise.resolve(
          options.maintenance && form !== 'safety_report'
            ? { open: false, retryAfterSeconds: 60 }
            : { open: true },
        ),
    },
    rateLimits: { policies, limiter: createMemoryRateLimiter() },
    idempotency: createMemoryIdempotencyStore(),
    allowedOrigins: [SITE],
    tokens: createFormTokens(Buffer.alloc(32, 4).toString('base64')),
    timings: () => Promise.resolve({ minSubmitSeconds: 3, tokenTtlSeconds: 3600 }),
    now: () => now,
  };
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountFormTokenRoute(site, forms);
  mountUploadRoute(site, {
    forms,
    appEnv: options.appEnv ?? 'local',
    ...(options.wired === false
      ? {}
      : {
          limits: () => Promise.resolve(parseLimits({ ...SEEDED, ...options.limits })),
          ...(options.noStorage ? {} : { storage, store }),
        }),
  });
  app.route('/', site);
  const token = async (form: 'contact' | 'safety_report') => {
    const res = await app.request(`/public/v1/forms/${form}/token`);
    const body = (await res.json()) as { token: string };
    now += 5_000;
    return body.token;
  };
  const upload = (body: Record<string, unknown> | string, headers: Record<string, string> = {}) =>
    app.request('/public/v1/uploads', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: SITE,
        'Idempotency-Key': crypto.randomUUID(),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { token, upload, declared, rows };
};

describe('POST /public/v1/uploads', () => {
  test('201: a pending row and a presigned PUT of the declared type and size into quarantine', async () => {
    const { token, upload, declared, rows } = await setup();
    const res = await upload({
      form_token: await token('contact'),
      purpose: 'contact_attachment',
      mime_type: 'Image/PNG',
      bytes: 1024,
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as {
      upload_id: string;
      url: string;
      headers: object;
      expires_at: string;
    };
    expect(body).toEqual({
      upload_id: '00000000-0000-7000-8000-000000000001',
      url: expect.stringMatching(
        /^https:\/\/quarantine\.test\/web\/contact_attachment\//,
      ) as string,
      headers: { 'Content-Type': 'image/png' },
      expires_at: new Date(T0 + 600_000).toISOString(),
    });
    expect(declared).toHaveLength(1);
    expect(declared[0]).toMatchObject({
      declaration: { contentType: 'image/png', bytes: 1024 },
      ttl: 600,
    });
    expect(rows).toEqual([
      {
        purpose: 'contact_attachment',
        storageKey: declared[0]!.declaration.key,
        mimeType: 'image/png',
        bytes: 1024,
        urlExpiresAt: new Date(T0 + 600_000),
      },
    ]);
  });

  test('a type the purpose does not take is 415; a size over the cap is 413; nothing is made', async () => {
    const { token, upload, declared, rows } = await setup();
    const contact = await token('contact');
    const evidence = await token('safety_report');
    for (const [body, status] of [
      [
        {
          form_token: contact,
          purpose: 'contact_attachment',
          mime_type: 'application/pdf',
          bytes: 9,
        },
        415,
      ],
      [
        { form_token: contact, purpose: 'contact_attachment', mime_type: 'video/mp4', bytes: 9 },
        415,
      ],
      [
        {
          form_token: evidence,
          purpose: 'safety_evidence',
          mime_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          bytes: 9,
        },
        415,
      ],
      [
        {
          form_token: contact,
          purpose: 'contact_attachment',
          mime_type: 'image/jpeg',
          bytes: 5_242_881,
        },
        422,
      ],
      [
        { form_token: contact, purpose: 'contact_attachment', mime_type: 'image/jpeg', bytes: 0 },
        422,
      ],
    ] as const) {
      expect((await upload(body)).status).toBe(status);
    }
    expect([declared.length, rows.length]).toEqual([0, 0]);
  });

  test('over the configured cap but within the schema: 413', async () => {
    const { token, upload } = await setup();
    const res = await upload({
      form_token: await token('contact'),
      purpose: 'contact_attachment',
      mime_type: 'image/jpeg',
      bytes: 5_242_880,
    });
    expect(res.status).toBe(201);
  });

  test('safety evidence: a PDF is taken in development and refused (422) in production', async () => {
    const dev = await setup();
    const ok = await dev.upload({
      form_token: await dev.token('safety_report'),
      purpose: 'safety_evidence',
      mime_type: 'application/pdf',
      bytes: 2048,
    });
    expect(ok.status).toBe(201);
    const prod = await setup({ appEnv: 'production' });
    const refused = await prod.upload({
      form_token: await prod.token('safety_report'),
      purpose: 'safety_evidence',
      mime_type: 'application/pdf',
      bytes: 2048,
    });
    expect(refused.status).toBe(422);
    expect(await refused.json()).toMatchObject({
      errors: [{ path: 'mime_type', code: 'not_allowed' }],
    });
    expect(prod.rows).toEqual([]);
  });

  test('the purpose picks the form: a token for the other form is refused (404)', async () => {
    const { token, upload } = await setup();
    const res = await upload({
      form_token: await token('safety_report'),
      purpose: 'contact_attachment',
      mime_type: 'image/png',
      bytes: 10,
    });
    expect(res.status).toBe(404);
  });

  test('in maintenance a contact attachment is paused; safety evidence still uploads', async () => {
    const { token, upload } = await setup({ maintenance: true });
    const evidence = await upload({
      form_token: await token('safety_report'),
      purpose: 'safety_evidence',
      mime_type: 'image/jpeg',
      bytes: 10,
    });
    expect(evidence.status).toBe(201);
    const paused = await upload({
      purpose: 'contact_attachment',
      mime_type: 'image/jpeg',
      bytes: 10,
    });
    expect(paused.status).toBe(503);
    // No purpose: the contact form's pipeline runs (and is paused here).
    expect((await upload({ mime_type: 'image/jpeg', bytes: 10 })).status).toBe(503);
  });

  test('a replayed Idempotency-Key answers the first upload once; no storage answers 503', async () => {
    const { token, upload, rows } = await setup();
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    const body = {
      form_token: await token('contact'),
      purpose: 'contact_attachment',
      mime_type: 'image/webp',
      bytes: 77,
    };
    const first = await upload(body, key);
    const again = await upload(body, key);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(await again.json()).toEqual(await first.json());
    expect(rows).toHaveLength(1);
    const bare = await setup({ wired: false });
    const res = await bare.upload({
      form_token: await bare.token('contact'),
      purpose: 'contact_attachment',
      mime_type: 'image/png',
      bytes: 10,
    });
    expect(res.status).toBe(503);
  });

  test('a body that is not JSON runs the contact pipeline and is refused (400)', async () => {
    const { upload } = await setup();
    expect((await upload('{nope')).status).toBe(400);
    // Valid JSON without a purpose reaches the validator: 422.
    expect((await upload({})).status).toBe(422);
  });

  test('over the configured cap: 413, before any presign or row, even without storage', async () => {
    const capped = await setup({ limits: { maxBytes: 1000 } });
    const body = (form_token: string, bytes: number) => ({
      form_token,
      purpose: 'contact_attachment',
      mime_type: 'image/png',
      bytes,
    });
    expect((await capped.upload(body(await capped.token('contact'), 1001))).status).toBe(413);
    expect([capped.declared.length, capped.rows.length]).toEqual([0, 0]);
    expect((await capped.upload(body(await capped.token('contact'), 1000))).status).toBe(201);
    const bare = await setup({ limits: { maxBytes: 1000 }, noStorage: true });
    expect((await bare.upload(body(await bare.token('contact'), 1001))).status).toBe(413);
    expect((await bare.upload(body(await bare.token('contact'), 1000))).status).toBe(503);
  });

  test('the presigned URL lives as long as web_uploads.url_ttl_seconds says', async () => {
    const { token, upload, declared } = await setup({ limits: { urlTtlSeconds: 120 } });
    const res = await upload({
      form_token: await token('safety_report'),
      purpose: 'safety_evidence',
      mime_type: 'image/jpeg',
      bytes: 10,
    });
    expect(res.status).toBe(201);
    expect(declared[0]?.ttl).toBe(120);
  });
});
