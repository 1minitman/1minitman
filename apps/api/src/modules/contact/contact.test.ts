import { describe, expect, test } from 'bun:test';
import type { FieldCipher } from '../../platform/crypto';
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
import { createFormTokens, mountFormTokenRoute, type PublicFormDeps } from '../public-forms';
import {
  addressDigest,
  HELD_RATE_LIMIT,
  mountContactRoutes,
  parseContactLimits,
  PAYLOAD_COLUMN,
  RECIPIENT_COLUMN,
  type ContactDeps,
  type ContactStore,
  type NewSubmission,
  type SubmissionTx,
  type UploadRow,
} from '.';

// `POST /public/v1/contact` and `POST /public/v1/safety-reports` (MOD-14-API-07, P-0565; TRX-350;
// plan §9: maintenance with the safety form exempt, the rate limit, the honeypot, the minimum time,
// a replayed Idempotency-Key, upload caps, unclean uploads), on an in-memory store that keeps
// nothing of a transaction that fails. Submit only stores and acknowledges: the row stays `new`
// for the worker's `contact.route_submissions` (P-0640, TRX-424).

const SITE = 'https://1minitman.test';
const T0 = 1_797_000_000_000;
const LIMITS = { retentionMonths: 24, maxAttachments: 3, safetyMaxAttachments: 5 };
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

type Row = NewSubmission & {
  reference: string;
  priority: 'normal' | 'urgent';
  status: string;
  routedTo: string | null;
  ticketId: string | null;
  attachmentIds: readonly string[];
};
type Ack = Parameters<SubmissionTx['queueAck']>[0];

const memoryStore = (uploads: UploadRow[]) => {
  const rows: Row[] = [];
  const acks: Ack[] = [];
  let seq = 100_001;
  let ids = 1;
  const store: ContactStore = {
    async transaction(fn) {
      const staged: Row[] = [];
      const stagedAcks: Ack[] = [];
      const attached: string[] = [];
      const row = (submissionId: string) => staged.find((r) => r.id === submissionId)!;
      const tx: SubmissionTx = {
        newId: () => Promise.resolve(id(ids++)),
        insert(input) {
          const safety = input.kind === 'safety';
          const urgent =
            input.safetyCategory === 'under_18' || input.safetyCategory === 'threats_violence';
          const created: Row = {
            ...input,
            reference: `${safety ? 'SR' : 'W'}-${seq++}`,
            priority: urgent ? 'urgent' : 'normal',
            status: 'new',
            routedTo: null,
            ticketId: null,
            attachmentIds: [],
          };
          staged.push(created);
          return Promise.resolve({ reference: created.reference, priority: created.priority });
        },
        lockUploads: (wanted) =>
          Promise.resolve(uploads.filter((upload) => wanted.includes(upload.id))),
        attachUploads(submissionId, attach, record) {
          attached.push(...attach);
          row(submissionId).attachmentIds = record;
          return Promise.resolve();
        },
        hold(submissionId) {
          row(submissionId).routedTo = HELD_RATE_LIMIT;
          return Promise.resolve();
        },
        queueAck(input) {
          stagedAcks.push(input);
          return Promise.resolve();
        },
      };
      const out = await fn(tx);
      rows.push(...staged);
      acks.push(...stagedAcks);
      for (const upload of uploads) if (attached.includes(upload.id)) upload.attached = true;
      return out;
    },
  };
  return { store, rows, acks };
};

/** Seals as `column|row|text`, so a test can read what was sealed for which row. */
const fakeCipher = (failOn?: string): FieldCipher => ({
  encrypt: (column, rowId, plaintext) =>
    column === failOn
      ? Promise.reject(new Error('kms down'))
      : Promise.resolve(
          new TextEncoder().encode(`${column}|${rowId}|${new TextDecoder().decode(plaintext)}`),
        ),
  decrypt: () => Promise.reject(new Error('not used')),
});
const opened = (sealed: Uint8Array | null) => (sealed ? new TextDecoder().decode(sealed) : null);

const setup = async (
  options: {
    maintenance?: boolean;
    max?: number;
    wired?: boolean;
    cipher?: FieldCipher | null;
    uploads?: UploadRow[];
    limits?: typeof LIMITS;
  } = {},
) => {
  let now = T0;
  const policies = createPolicyStore(
    staticPolicySource([
      {
        key: 'public.forms',
        scope: 'ip',
        maxRequests: options.max ?? 10,
        windowSeconds: 3600,
        lockoutSeconds: null,
        algorithm: 'sliding_window',
        isActive: true,
      },
    ]),
  );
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
    tokens: createFormTokens(Buffer.alloc(32, 9).toString('base64')),
    timings: () => Promise.resolve({ minSubmitSeconds: 3, tokenTtlSeconds: 3600 }),
    now: () => now,
  };
  const memory = memoryStore(options.uploads ?? []);
  const contact: ContactDeps = {
    store: memory.store,
    cipher: options.cipher === undefined ? fakeCipher() : options.cipher,
    limits: () => Promise.resolve(options.limits ?? LIMITS),
  };
  const app = createRouter();
  app.use('*', requestContext(createLogger('error')));
  app.onError(errorHandler);
  const site = createRouter().basePath('/public/v1') as Router;
  mountFormTokenRoute(site, forms);
  mountContactRoutes(site, { forms, ...(options.wired === false ? {} : { contact }) });
  app.route('/', site);
  /** A token, and the clock moved past the minimum time (`wait` 0: sent at once). */
  const token = async (form: 'contact' | 'safety_report' | 'investor_contact', wait = 5_000) => {
    const res = await app.request(`/public/v1/forms/${form}/token`);
    const body = (await res.json()) as { token: string };
    now += wait;
    return body.token;
  };
  const post = (
    path: 'contact' | 'safety-reports' | 'investor-contact',
    body: Record<string, unknown> | string,
    headers: Record<string, string> = {},
  ) =>
    app.request(`/public/v1/${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: SITE,
        'Idempotency-Key': crypto.randomUUID(),
        'cf-connecting-ip': '9.9.9.9',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const contactForm = async (fields: Record<string, unknown> = {}) => ({
    form_token: await token('contact'),
    kind: 'general',
    name: 'Ada',
    email: 'Ada@Example.test',
    message: 'Hello',
    locale: 'en',
    ...fields,
  });
  const safetyForm = async (fields: Record<string, unknown> = {}) => ({
    form_token: await token('safety_report'),
    category: 'harassment',
    details: 'What happened',
    locale: 'en',
    ...fields,
  });
  const investorForm = async (fields: Record<string, unknown> = {}) => ({
    form_token: await token('investor_contact'),
    name: 'Ada',
    email: 'Ada@Example.test',
    organisation: 'Obi Capital',
    investor_type: 'angel',
    message: 'We would like to hear about your seed round.',
    locale: 'en',
    ...fields,
  });
  return { ...memory, token, post, contactForm, safetyForm, investorForm };
};

describe('the limits', () => {
  test('config values are bounded by rule 20 and the seeded range; a bad value takes the seed', () => {
    expect(
      parseContactLimits({ retentionMonths: 24, maxAttachments: 3, safetyMaxAttachments: 5 }),
    ).toEqual(LIMITS);
    expect(
      parseContactLimits({ retentionMonths: 999, maxAttachments: 9, safetyMaxAttachments: -1 }),
    ).toEqual({ retentionMonths: 120, maxAttachments: 3, safetyMaxAttachments: 0 });
    expect(
      parseContactLimits({
        retentionMonths: '24',
        maxAttachments: null,
        safetyMaxAttachments: 2.5,
      }),
    ).toEqual(LIMITS);
  });
});

describe('POST /public/v1/contact', () => {
  test('202 W-n: the row first, the truncated address, the extra fields sealed, W04 queued', async () => {
    const { post, contactForm, rows, acks } = await setup();
    const res = await post(
      'contact',
      await contactForm({
        kind: 'press',
        topic: 'Interview',
        extra: { outlet: 'Daily' },
        source_page: '/press',
      }),
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ reference: 'W-100001' });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect({ ...row, payloadEnc: opened(row.payloadEnc) }).toEqual({
      id: id(1),
      kind: 'press',
      topic: 'Interview',
      name: 'Ada',
      company: null,
      email: 'Ada@Example.test',
      message: 'Hello',
      payloadEnc: `${PAYLOAD_COLUMN}|${id(1)}|{"outlet":"Daily"}`,
      sourcePage: '/press',
      locale: 'en',
      safetyCategory: null,
      ipPrefix: '9.9.9.0/24',
      retentionMonths: 24,
      reference: 'W-100001',
      priority: 'normal',
      status: 'new',
      routedTo: null,
      ticketId: null,
      attachmentIds: [],
    });
    expect(acks).toHaveLength(1);
    expect({ ...acks[0]!, addressEncrypted: opened(acks[0]!.addressEncrypted) }).toEqual({
      templateCode: 'W04',
      submissionId: id(1),
      addressEncrypted: `${RECIPIENT_COLUMN}|${id(1)}|ada@example.test`,
      addressHash: addressDigest(' ada@example.TEST'),
      locale: 'en',
      reference: 'W-100001',
    });
    expect(acks[0]!.addressHash).toHaveLength(32);
  });

  test('support and data_request are stored new and unrouted, for the worker and A29', async () => {
    const { post, contactForm, rows } = await setup();
    expect((await post('contact', await contactForm({ kind: 'support' }))).status).toBe(202);
    expect((await post('contact', await contactForm({ kind: 'data_request' }))).status).toBe(202);
    expect(
      rows.map(({ kind, status, routedTo, ticketId }) => ({ kind, status, routedTo, ticketId })),
    ).toEqual([
      { kind: 'support', status: 'new', routedTo: null, ticketId: null },
      { kind: 'data_request', status: 'new', routedTo: null, ticketId: null },
    ]);
  });

  test('422 for a missing name or address, a safety kind, a long topic or message, a bad address', async () => {
    const { post, contactForm, rows } = await setup();
    for (const fields of [
      { name: undefined },
      { email: undefined },
      { kind: 'safety' },
      { topic: 'x'.repeat(81) },
      { message: 'x'.repeat(5001) },
      { message: '' },
      { email: 'not-an-address' },
      { email: 'a@b' },
      { locale: 'de' },
    ]) {
      const res = await post('contact', await contactForm(fields));
      expect([JSON.stringify(fields), res.status]).toEqual([JSON.stringify(fields), 422]);
    }
    expect(rows).toEqual([]);
  });

  test('extra fields without a field key: 503 and nothing stored; without extra fields, no W04', async () => {
    const { post, contactForm, rows, acks } = await setup({ cipher: null });
    const refused = await post('contact', await contactForm({ extra: { company: 'X' } }));
    expect(await refused.json()).toMatchObject({ status: 503, reason: 'dependency_unavailable' });
    expect(rows).toEqual([]);
    expect((await post('contact', await contactForm({ extra: {} }))).status).toBe(202);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payloadEnc).toBeNull();
    expect(acks).toEqual([]);
  });

  test('a sealing failure skips the acknowledgement, never the submission', async () => {
    const { post, contactForm, rows, acks } = await setup({ cipher: fakeCipher(RECIPIENT_COLUMN) });
    expect((await post('contact', await contactForm())).status).toBe(202);
    expect([rows.length, acks.length]).toEqual([1, 0]);
  });

  test('uploads: the cap, a repeat, an unknown, a used or a wrong-purpose file is 422', async () => {
    const uploads: UploadRow[] = [
      { id: id(11), purpose: 'contact_attachment', scanStatus: 'clean', attached: false },
      { id: id(12), purpose: 'contact_attachment', scanStatus: 'clean', attached: true },
      { id: id(13), purpose: 'safety_evidence', scanStatus: 'clean', attached: false },
    ];
    const { post, contactForm, rows } = await setup({ uploads });
    for (const upload_ids of [
      [id(11), id(21), id(22), id(23)],
      [id(11), id(11)],
      [id(99)],
      [id(12)],
      [id(13)],
    ]) {
      const res = await post('contact', await contactForm({ upload_ids }));
      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        errors: [{ path: 'upload_ids', code: 'not_allowed' }],
      });
    }
    expect(rows).toEqual([]);
  });

  test('uploads: a file not yet clean is 409 media_not_ready; clean ones are attached and recorded', async () => {
    const uploads: UploadRow[] = [
      { id: id(11), purpose: 'contact_attachment', scanStatus: 'clean', attached: false },
      { id: id(12), purpose: 'contact_attachment', scanStatus: 'pending', attached: false },
    ];
    const { post, contactForm, rows } = await setup({ uploads });
    const pending = await post('contact', await contactForm({ upload_ids: [id(11), id(12)] }));
    expect(await pending.json()).toMatchObject({ status: 409, reason: 'media_not_ready' });
    expect(rows).toEqual([]);
    expect(uploads[0]!.attached).toBe(false);
    expect((await post('contact', await contactForm({ upload_ids: [id(11)] }))).status).toBe(202);
    expect(rows[0]!.attachmentIds).toEqual([id(11)]);
    expect(uploads[0]!.attached).toBe(true);
  });

  test('exactly the cap: three clean files on a contact form are taken', async () => {
    const uploads: UploadRow[] = [21, 22, 23].map((n) => ({
      id: id(n),
      purpose: 'contact_attachment' as const,
      scanStatus: 'clean' as const,
      attached: false,
    }));
    const { post, contactForm, rows } = await setup({ uploads });
    const res = await post('contact', await contactForm({ upload_ids: [id(21), id(22), id(23)] }));
    expect(res.status).toBe(202);
    expect(rows[0]!.attachmentIds).toEqual([id(21), id(22), id(23)]);
  });

  test('the retention comes from contact.retention_months', async () => {
    const { post, contactForm, rows } = await setup({ limits: { ...LIMITS, retentionMonths: 6 } });
    expect((await post('contact', await contactForm())).status).toBe(202);
    expect(rows[0]!.retentionMonths).toBe(6);
  });

  test('a replayed Idempotency-Key answers the first result once', async () => {
    const { post, contactForm, rows } = await setup();
    const key = { 'Idempotency-Key': crypto.randomUUID() };
    const body = await contactForm();
    const first = await post('contact', body, key);
    const again = await post('contact', body, key);
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(await again.json()).toEqual(await first.json());
    expect(rows).toHaveLength(1);
  });

  test('not wired: 503 after the pipeline', async () => {
    const { post, contactForm } = await setup({ wired: false });
    expect(await (await post('contact', await contactForm())).json()).toMatchObject({
      status: 503,
      reason: 'dependency_unavailable',
    });
  });
});

describe('POST /public/v1/safety-reports', () => {
  test('202 with the SR reference only; who and when sealed; anonymous: no ticket, no W05', async () => {
    const { post, safetyForm, rows, acks } = await setup();
    const res = await post(
      'safety-reports',
      await safetyForm({ who: 'A profile', when: 'Yesterday', source_page: '/safety' }),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ reference: 'SR-100001' });
    expect({ ...rows[0]!, payloadEnc: opened(rows[0]!.payloadEnc) }).toMatchObject({
      kind: 'safety',
      safetyCategory: 'harassment',
      message: 'What happened',
      name: null,
      email: null,
      payloadEnc: `${PAYLOAD_COLUMN}|${id(1)}|{"who":"A profile","when":"Yesterday"}`,
      priority: 'normal',
      status: 'new',
    });
    expect(acks).toEqual([]);
  });

  test('with an address: W05; urgent: stored urgent and new, for the worker to route', async () => {
    const { post, safetyForm, rows, acks } = await setup();
    const res = await post(
      'safety-reports',
      await safetyForm({ category: 'under_18', email: 'me@example.test', locale: 'fr' }),
    );
    expect(await res.json()).toEqual({ reference: 'SR-100001' });
    expect(rows[0]).toMatchObject({
      priority: 'urgent',
      payloadEnc: null,
      status: 'new',
      routedTo: null,
      ticketId: null,
    });
    expect(acks).toMatchObject([{ templateCode: 'W05', locale: 'fr', reference: 'SR-100001' }]);
  });

  test('open in maintenance while the contact form answers 503', async () => {
    const { post, safetyForm, rows } = await setup({ maintenance: true });
    expect((await post('safety-reports', await safetyForm())).status).toBe(202);
    const paused = await post('contact', { name: 'x' });
    expect(paused.status).toBe(503);
    expect(paused.headers.get('retry-after')).toBe('60');
    expect(rows).toHaveLength(1);
  });

  test('exactly the safety cap: five clean evidence files are taken, a sixth is refused (rule 20)', async () => {
    const uploads: UploadRow[] = [31, 32, 33, 34, 35, 36].map((n) => ({
      id: id(n),
      purpose: 'safety_evidence' as const,
      scanStatus: 'clean' as const,
      attached: false,
    }));
    const { post, safetyForm, rows } = await setup({ uploads });
    const six = [31, 32, 33, 34, 35, 36].map(id);
    expect((await post('safety-reports', await safetyForm({ upload_ids: six }))).status).toBe(422);
    expect(rows).toEqual([]);
    const five = six.slice(0, 5);
    expect((await post('safety-reports', await safetyForm({ upload_ids: five }))).status).toBe(202);
    expect(rows[0]!.attachmentIds).toEqual(five);
  });

  test('over public.forms: the report is stored, answered and held; the contact form gets 429', async () => {
    const { post, safetyForm, contactForm, rows, acks } = await setup({ max: 1 });
    expect((await post('contact', await contactForm())).status).toBe(202);
    expect((await post('contact', await contactForm())).status).toBe(429);
    const res = await post(
      'safety-reports',
      await safetyForm({ category: 'threats_violence', email: 'me@example.test' }),
    );
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ reference: 'SR-100002' });
    // Held but urgent: no W05 (the contact form's W04 is the only e-mail); the row is held and
    // new, and the worker still opens its case (never silent; GAP-MOD14-36).
    expect(rows[1]).toMatchObject({
      kind: 'safety',
      routedTo: HELD_RATE_LIMIT,
      status: 'new',
      priority: 'urgent',
    });
    expect(acks.map((ack) => ack.templateCode)).toEqual(['W04']);
  });

  test('a held report that is not urgent stays held and sends no W05', async () => {
    const { post, safetyForm, contactForm, rows, acks } = await setup({ max: 1 });
    expect((await post('contact', await contactForm())).status).toBe(202);
    const res = await post(
      'safety-reports',
      await safetyForm({ category: 'scam_money', email: 'me@example.test' }),
    );
    expect(res.status).toBe(202);
    expect(rows[1]).toMatchObject({ routedTo: HELD_RATE_LIMIT, status: 'new', priority: 'normal' });
    expect(acks.map((ack) => ack.templateCode)).toEqual(['W04']);
  });

  test('the honeypot answers a decoy and stores nothing, on both forms; too fast is 409', async () => {
    const { post, rows, token } = await setup();
    const contact = await post('contact', { honeypot: 'x', name: 'spam' });
    const safety = await post('safety-reports', { honeypot: 'x' });
    expect([contact.status, safety.status]).toEqual([202, 202]);
    expect(((await contact.json()) as { reference: string }).reference).toMatch(/^W-\d{6}$/);
    expect(((await safety.json()) as { reference: string }).reference).toMatch(/^SR-\d{6}$/);
    const early = await post('safety-reports', {
      form_token: await token('safety_report', 0),
      category: 'hate',
      details: 'x',
      locale: 'en',
    });
    expect(await early.json()).toMatchObject({ status: 409, reason: 'cooldown' });
    expect(rows).toEqual([]);
  });

  test('uploads: never refused for a scan; clean recorded, pending kept from reuse, infected left out', async () => {
    const uploads: UploadRow[] = [
      { id: id(11), purpose: 'safety_evidence', scanStatus: 'clean', attached: false },
      { id: id(12), purpose: 'safety_evidence', scanStatus: 'pending', attached: false },
      { id: id(13), purpose: 'safety_evidence', scanStatus: 'infected', attached: false },
      { id: id(14), purpose: 'safety_evidence', scanStatus: 'rejected_type', attached: false },
    ];
    const { post, safetyForm, rows } = await setup({ uploads });
    const res = await post(
      'safety-reports',
      await safetyForm({ upload_ids: [id(11), id(12), id(13), id(14)] }),
    );
    expect(res.status).toBe(202);
    expect(rows[0]!.attachmentIds).toEqual([id(11)]);
    expect(uploads.map((upload) => upload.attached)).toEqual([true, true, false, false]);
    const six = [11, 12, 13, 14, 15, 16].map(id);
    expect((await post('safety-reports', await safetyForm({ upload_ids: six }))).status).toBe(422);
  });
});

describe('POST /public/v1/investor-contact (P-0913)', () => {
  test('202 W-n, no-store: kind investor, the organisation in company, the rest sealed, no acknowledgement', async () => {
    const { post, investorForm, rows, acks } = await setup();
    const res = await post(
      'investor-contact',
      await investorForm({ role: 'Partner', cheque_range: '50k to 250k', heard_from: 'Press' }),
    );
    expect(res.status).toBe(202);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ reference: 'W-100001' });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect({ ...row, payloadEnc: opened(row.payloadEnc) }).toMatchObject({
      kind: 'investor',
      topic: null,
      name: 'Ada',
      company: 'Obi Capital',
      email: 'Ada@Example.test',
      message: 'We would like to hear about your seed round.',
      payloadEnc: `${PAYLOAD_COLUMN}|${id(1)}|{"investor_type":"angel","role":"Partner","cheque_range":"50k to 250k","heard_from":"Press"}`,
      sourcePage: '/investors/contact',
      ipPrefix: '9.9.9.0/24',
      attachmentIds: [],
    });
    // GAP-MOD15-15: no acknowledgement template exists for an investor enquiry yet.
    expect(acks).toEqual([]);
  });

  test('422 for a short message, a missing organisation, an unknown investor type or a long cheque label', async () => {
    const { post, investorForm, rows } = await setup();
    for (const bad of [
      { message: 'Too short' },
      { organisation: undefined },
      { investor_type: 'bank' },
      { cheque_range: 'x'.repeat(61) },
      { message: 'x'.repeat(2001) },
    ]) {
      expect((await post('investor-contact', await investorForm(bad))).status).toBe(422);
    }
    expect(rows).toEqual([]);
  });

  test('a filled honeypot answers a W-n reference and stores nothing', async () => {
    const { post, investorForm, rows } = await setup();
    const res = await post('investor-contact', await investorForm({ honeypot: 'x' }));
    expect(res.status).toBe(202);
    expect(((await res.json()) as { reference: string }).reference).toMatch(/^W-\d{6}$/);
    expect(rows).toEqual([]);
  });

  test('no field key: 503 and nothing stored (its fields cannot be sealed)', async () => {
    const { post, investorForm, rows } = await setup({ cipher: null });
    expect((await post('investor-contact', await investorForm())).status).toBe(503);
    expect(rows).toEqual([]);
  });
});
