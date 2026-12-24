import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import type { FieldCipher } from '../../platform/crypto';
import {
  HELD_RATE_LIMIT,
  postgresContactStore,
  submit,
  type ContactDeps,
  type SubmissionInput,
} from '.';

// Website contact submissions and safety reports on PostgreSQL, as the member API login writes
// them (MOD-14-API-07, P-0565; TRX-350; rules 15–21): the trigger's reference, priority and SLA,
// retention from config, the truncated address only, uploads attached, W04 and W05 in the outbox.
// The row is left `new` and unrouted: the worker's `contact.route_submissions` routes it (P-0640).

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;

/** Seals nothing secret: the test reads only that a value was stored. */
const cipher: FieldCipher = {
  encrypt: (column, rowId, plaintext) =>
    Promise.resolve(new TextEncoder().encode(`${column}|${rowId}|${plaintext.length}`)),
  decrypt: () => Promise.reject(new Error('not used')),
};
const quiet = { warn: () => undefined };

describe.skipIf(!memberUrl || !ownerUrl)('contact submissions on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  let deps: ContactDeps;
  const run = crypto.randomUUID().slice(0, 8);
  const made: string[] = [];

  const base = (fields: Partial<SubmissionInput>): SubmissionInput => ({
    form: 'contact',
    kind: 'general',
    name: 'Test Person',
    email: `contact-${run}@example.test`,
    message: 'A test message',
    uploadIds: [],
    locale: 'en',
    ipPrefix: '203.0.113.0/24',
    held: false,
    ...fields,
  });
  const send = async (fields: Partial<SubmissionInput>) => {
    const out = await submit(deps, base(fields), quiet);
    made.push(out.submissionId);
    return out;
  };
  const row = async (id: string) => {
    const [found] = await owner<
      {
        reference: string;
        priority: string;
        sla: boolean;
        status: string;
        routed_to: string | null;
        ip_prefix: string | null;
        ip: string | null;
        user_agent: string | null;
        bot_score: number | null;
        sealed: boolean;
        attachments: string[];
        retention_ok: boolean;
      }[]
    >`
      SELECT reference, priority, sla_due_at IS NOT NULL AS sla, status, routed_to,
             ip_prefix::text AS ip_prefix, ip::text AS ip, user_agent, bot_score,
             payload_enc IS NOT NULL AS sealed, attachment_ids::text[] AS attachments,
             abs(extract(epoch FROM retention_until - (created_at + interval '24 months'))) < 5
               AS retention_ok
        FROM contact_submissions WHERE id = ${id}::uuid`;
    return found!;
  };
  const outbox = async (id: string) => [
    ...(await owner<
      {
        template_code: string;
        recipient_kind: string;
        channel: string;
        sealed: boolean;
        hash_bytes: number;
        params: { reference?: string };
      }[]
    >`
      SELECT template_code, recipient_kind, channel::text AS channel,
             recipient_enc IS NOT NULL AS sealed, octet_length(recipient_hash) AS hash_bytes, params
        FROM notifications WHERE recipient_ref_id = ${id}::uuid ORDER BY created_at`),
  ];
  const upload = async (n: number, purpose: string, scan: 'clean' | 'pending') => {
    const [made] = await owner<{ id: string }[]>`
      INSERT INTO web_uploads (purpose, storage_key, mime_type, bytes, upload_url_expires_at,
                               scan_status, scanned_at)
      VALUES (${purpose}, ${`web/${purpose}/${run}-${n}`}, 'image/png', 100,
              now() + interval '10 minutes', ${scan},
              ${scan === 'pending' ? null : new Date().toISOString()}::timestamptz)
      RETURNING id::text AS id`;
    return made!.id;
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local', max: 1 });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    deps = {
      store: postgresContactStore(database),
      cipher,
      limits: () =>
        Promise.resolve({ retentionMonths: 24, maxAttachments: 3, safetyMaxAttachments: 5 }),
    };
  });

  afterAll(async () => {
    await owner`DELETE FROM web_uploads WHERE storage_key LIKE ${`web/%/${run}-%`}`;
    for (const id of made) {
      await owner`DELETE FROM notifications WHERE recipient_ref_id = ${id}::uuid`;
      await owner`DELETE FROM contact_submissions WHERE id = ${id}::uuid`;
    }
    await owner.end();
    await database.close();
  });

  test('a contact submission: W-n, the truncated address only, retention, uploads, W04', async () => {
    const file = await upload(1, 'contact_attachment', 'clean');
    const { reference, submissionId } = await send({
      kind: 'support',
      topic: 'Billing',
      extra: { company: 'Test Co' },
      uploadIds: [file],
    });
    expect(reference).toMatch(/^W-\d+$/);
    expect(await row(submissionId)).toEqual({
      reference,
      priority: 'normal',
      sla: false,
      status: 'new',
      routed_to: null,
      ip_prefix: '203.0.113.0/24',
      ip: null,
      user_agent: null,
      bot_score: null,
      sealed: true,
      attachments: [file],
      retention_ok: true,
    });
    const [attached] = await owner<{ type: string; id: string }[]>`
      SELECT attached_to_type AS type, attached_to_id::text AS id
        FROM web_uploads WHERE id = ${file}::uuid`;
    expect(attached).toEqual({ type: 'contact_submissions', id: submissionId });
    expect(await outbox(submissionId)).toEqual([
      {
        template_code: 'W04',
        recipient_kind: 'contact',
        channel: 'email',
        sealed: true,
        hash_bytes: 32,
        params: { reference },
      },
    ]);
  });

  test('an investor enquiry (P-0913): kind investor, the organisation stored in company, the rest sealed, no acknowledgement', async () => {
    const { reference, submissionId } = await send({
      form: 'investor',
      kind: 'investor',
      company: 'Obi Capital',
      message: 'We would like to hear about your seed round.',
      extra: { investor_type: 'angel' },
      sourcePage: '/investors/contact',
    });
    expect(reference).toMatch(/^W-\d+$/);
    const [stored] = await owner<
      { kind: string; company: string | null; source_page: string; sealed: boolean }[]
    >`SELECT kind::text, company, source_page, payload_enc IS NOT NULL AS sealed
        FROM contact_submissions WHERE id = ${submissionId}::uuid`;
    expect({ ...stored }).toEqual({
      kind: 'investor',
      company: 'Obi Capital',
      source_page: '/investors/contact',
      sealed: true,
    });
    // GAP-MOD15-15: no acknowledgement template exists for an investor enquiry yet.
    expect(await outbox(submissionId)).toEqual([]);
  });

  test('an urgent safety report with an address: SR-n, urgent, an SLA, pending evidence kept, W05', async () => {
    const clean = await upload(2, 'safety_evidence', 'clean');
    const pending = await upload(3, 'safety_evidence', 'pending');
    const { reference, submissionId } = await send({
      form: 'safety',
      kind: 'safety',
      safetyCategory: 'under_18',
      name: undefined,
      extra: { who: 'someone' },
      uploadIds: [clean, pending],
    });
    expect(reference).toMatch(/^SR-\d+$/);
    expect(await row(submissionId)).toMatchObject({
      priority: 'urgent',
      sla: true,
      status: 'new',
      routed_to: null,
      attachments: [clean],
    });
    const attached = await owner<{ id: string }[]>`
      SELECT id::text AS id FROM web_uploads WHERE attached_to_id = ${submissionId}::uuid
       ORDER BY id`;
    expect(attached.map((r) => r.id).sort()).toEqual([clean, pending].sort());
    expect((await outbox(submissionId)).map((n) => [n.template_code, n.params])).toEqual([
      ['W05', { reference }],
    ]);
  });

  test('an anonymous safety report is allowed and sends nothing; an anonymous contact is refused', async () => {
    const { submissionId } = await send({
      form: 'safety',
      kind: 'safety',
      safetyCategory: 'scam_money',
      name: undefined,
      email: undefined,
    });
    expect(await row(submissionId)).toMatchObject({ priority: 'normal', sla: true });
    expect(await outbox(submissionId)).toEqual([]);
    const code = await submit(deps, base({ name: undefined, email: undefined }), quiet).then(
      () => 'ok',
      (error: { cause?: { code?: string }; code?: string }) => error.cause?.code ?? error.code,
    );
    expect(code).toBe('23514');
  });

  test('a held report is stored with routed_to held_rate_limit, unrouted and unacknowledged', async () => {
    const { reference, submissionId } = await send({
      form: 'safety',
      kind: 'safety',
      safetyCategory: 'threats_violence',
      name: undefined,
      held: true,
    });
    expect(reference).toMatch(/^SR-\d+$/);
    expect(await row(submissionId)).toMatchObject({
      priority: 'urgent',
      status: 'new',
      routed_to: HELD_RATE_LIMIT,
    });
    expect(await outbox(submissionId)).toEqual([]);
  });

  test('retention_until follows contact.retention_months, not a fixed 24', async () => {
    const { submissionId } = await submit(
      {
        ...deps,
        limits: () =>
          Promise.resolve({ retentionMonths: 6, maxAttachments: 3, safetyMaxAttachments: 5 }),
      },
      base({}),
      quiet,
    );
    made.push(submissionId);
    const [found] = await owner<{ ok: boolean }[]>`
      SELECT abs(extract(epoch FROM retention_until - (created_at + interval '6 months'))) < 5 AS ok
        FROM contact_submissions WHERE id = ${submissionId}::uuid`;
    expect(found?.ok).toBe(true);
  });

  test('a safety report is due by the two SLA keys: urgent from .urgent, any other from .normal (rule 16)', async () => {
    const due = async (id: string) => {
      const [found] = await owner<{ priority: string; minutes: number }[]>`
        SELECT priority, round(extract(epoch FROM sla_due_at - created_at) / 60)::int AS minutes
          FROM contact_submissions WHERE id = ${id}::uuid`;
      return found;
    };
    // Values the seeds do not hold (60 and 1440), so only the keys can produce them.
    await withRemoteConfigForTest(
      { 'contact.safety_sla_minutes.urgent': 90, 'contact.safety_sla_minutes.normal': 600 },
      async () => {
        const urgent = await send({
          form: 'safety',
          kind: 'safety',
          safetyCategory: 'threats_violence',
          name: undefined,
          email: undefined,
        });
        const normal = await send({
          form: 'safety',
          kind: 'safety',
          safetyCategory: 'scam_money',
          name: undefined,
          email: undefined,
        });
        expect(await due(urgent.submissionId)).toEqual({ priority: 'urgent', minutes: 90 });
        expect(await due(normal.submissionId)).toEqual({ priority: 'normal', minutes: 600 });
      },
    );
  });
});
