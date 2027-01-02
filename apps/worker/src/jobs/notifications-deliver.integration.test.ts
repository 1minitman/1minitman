import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import {
  acquireSharedTablesLock,
  type TestTemplateCode,
  withSharedTablesLock,
} from '@1minitman/db/test-support';
import {
  createRecordingSenders,
  createTwilioSmsSender,
  DEFAULT_SEND_TIMEOUT_MS,
  SenderError,
  type EmailSender,
  type SmsSender,
} from '@1minitman/messaging';
import {
  EMAIL_COPY_FIXTURE_CODES,
  EMAIL_COPY_FIXTURE_EXPECTED,
  EMAIL_COPY_FIXTURE_FALLBACK,
  EMAIL_COPY_FIXTURE_PARAMS,
  emailCopyFixture,
} from '@1minitman/messaging/testing/email-copy';
import { createFieldCipher, localMasterKeySource } from '@1minitman/storage';
import postgres from 'postgres';
import {
  deliverOne,
  MARKETING_CONSENT_WITHDRAWN,
  paramColumn,
  RECIPIENT_COLUMN,
  SEND_OUTCOME_UNKNOWN,
  SMS_LEASE_MS,
  SMS_SEND_TIMEOUT_MS,
  type DeliveryDeps,
  type InboxSignal,
  type RunTx,
} from '../notifications/deliver';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { processResendEvents, takeResendEvent } from '../notifications/resend-events';
import { createNotificationsDeliver } from './notifications-deliver';

// notifications.deliver v1 as app_worker: e-mail (MOD-11-WRK-01a, TRX-149), SMS and in-app
// (MOD-11-WRK-01b, TRX-151). The test makes its own templates (N91–N99) and strings, so it needs no real copy, and dates its rows in 2000 so
// they are the oldest due rows whatever else the database holds. Every address is synthetic.
const ready = databaseTestsReady && Boolean(migrationUrl);

// N87: the template whose e-mail must match the A25 preview's (P-0285), from the shared fixture.
const FIXTURE = EMAIL_COPY_FIXTURE_CODES.worker;
const fixture = emailCopyFixture(FIXTURE);
const CODES = [
  'N91',
  'N92',
  'N93',
  'N94',
  'N95',
  'N96',
  'N97',
  'N98',
  'N99',
  FIXTURE,
] as const satisfies readonly TestTemplateCode[];
const CONSOLE = 'https://admin.example.test';
const SITE = 'https://www.example.test';

describe.skipIf(!ready)('notifications.deliver', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(9)));
  const run = crypto.randomUUID().slice(0, 8);
  const made: string[] = [];
  let memberId = '';

  const clearTest = async () => {
    await owner`DELETE FROM notifications WHERE template_code IN ${owner(CODES)}`;
    await owner`DELETE FROM notification_templates WHERE code IN ${owner(CODES)}`;
    await owner`DELETE FROM i18n_strings WHERE key LIKE 'test.wrk01a.%'`;
    await owner`DELETE FROM i18n_strings
      WHERE key IN ${owner(Object.values(fixture.strings).map((string) => string.key))}`;
    await owner`DELETE FROM email_suppressions WHERE email LIKE ${`%.${run}@example.test`}`;
  };

  const template = (
    code: string,
    category: string,
    deepLink: string,
    required: string[] = ['email'],
    channels: string[] = ['email'],
  ) => owner`
    INSERT INTO notification_templates
      (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
       deep_link, throttle_rule)
    VALUES (${code}, ${category}, ${owner.array(channels)}::notif_channel_t[], ${owner.array(required)}::notif_channel_t[],
            'synthetic test template', ${`test.wrk01a.${code}.title`},
            ${`test.wrk01a.${code}.body`}, ${deepLink}, 'none')`;

  const copy = (code: string, locale: string, title: string, body: string) => owner`
    INSERT INTO i18n_strings (key, locale, value, is_icu, status)
    VALUES (${`test.wrk01a.${code}.title`}, ${locale}, ${title}, true, 'published'),
           (${`test.wrk01a.${code}.body`}, ${locale}, ${body}, true, 'published')`;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    await clearTest();
    await template('N91', 'security', '/invite/:token');
    await copy('N91', 'en', 'Hello {name}', "Open {link} to join. It''s yours.");
    await template('N92', 'security', 'none'); // no copy at all
    await template('N93', 'likes', 'D1-Home', []);
    await copy('N93', 'en', 'Likes', 'Someone liked you.');
    await template('N94', 'news', 'none', []);
    await copy('N94', 'en', 'News', 'News.');
    await template('N95', 'security', 'none');
    await copy('N95', 'en', 'Days', '{count, plural, one {# day} other {# days}}');
    // Malformed ICU, as validation refuses it (GAP-MOD11-19): only a direct write publishes it.
    await copy('N95', 'fr', 'Jours', '{count, plural, one {# jour}');
    await template('N96', 'security', 'none');
    await copy('N96', 'en', 'Missing', 'Hi {nobody}');
    // SMS: a body and no title, as an SMS has none.
    await template('N97', 'account', '/waitlist/confirm', [], ['email', 'sms']);
    await owner`
      INSERT INTO i18n_strings (key, locale, value, is_icu, status)
      VALUES ('test.wrk01a.N97.body', 'en', 'Code {code}: {link}', true, 'published')`;
    // In-app: rendered by the client, so no copy at all.
    await template('N98', 'likes', 'D16', [], ['push', 'in_app']);
    // A required e-mail in a category whose e-mail is off by default.
    await template('N99', 'likes', 'none');
    await copy('N99', 'en', 'Required', 'Always sent.');
    await owner`
      INSERT INTO notification_templates
        (code, category_key, channels, required_channels, trigger_desc, title_key, body_key,
         deep_link, throttle_rule)
      VALUES (${FIXTURE}, 'security', '{email}', '{email}', 'synthetic e-mail copy test',
              ${fixture.titleKey}, ${fixture.bodyKey}, 'none', 'none')`;
    for (const string of Object.values(fixture.strings)) {
      await owner`
        INSERT INTO i18n_strings (key, locale, value, is_icu, status)
        VALUES (${string.key}, 'en', ${string.value}, true, 'published')`;
    }
    const [member] = await owner<{ id: string }[]>`
      INSERT INTO users (email) VALUES (${`member.${run}@example.test`}) RETURNING id`;
    memberId = member!.id;
  });

  // Delivery takes the oldest due row in the whole table, so these tests also take rows other
  // suites queued (the API's invite mail, whose sealed token delivery strips). Each test holds the
  // shared lock, which the API tests that read their queued rows take too.
  let releaseLock: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    releaseLock = await acquireSharedTablesLock(workerUrl);
  }, 120_000);

  afterEach(async () => {
    await releaseLock?.();
    releaseLock = undefined;
    if (made.length > 0) await owner`DELETE FROM notifications WHERE id IN ${owner(made)}`;
    made.length = 0;
  });

  afterAll(async () => {
    await owner`DELETE FROM inbox_items WHERE user_id = ${memberId}`;
    await clearTest();
    if (resendIds.length > 0) {
      await owner`DELETE FROM webhook_events WHERE provider = 'resend' AND event_id IN ${owner(resendIds)}`;
    }
    // The cascade must not deadlock with partition DDL (40P01): under the shared lock.
    await withSharedTablesLock(() => owner`DELETE FROM users WHERE id = ${memberId}`, migrationUrl);
    await Promise.all([owner.end(), worker.close()]);
  });

  const sealed = async (column: string, rowId: string, text: string) =>
    Buffer.from(await cipher.encrypt(column, rowId, new TextEncoder().encode(text)));

  /** A staff (or other non-member) row with a sealed address, dated 2000. */
  const other = async (
    code: string,
    options: {
      kind?: string;
      address?: string;
      params?: Record<string, unknown>;
      token?: string;
      refId?: string | null;
      locale?: string;
    } = {},
  ) => {
    const refId = options.refId === undefined ? crypto.randomUUID() : options.refId;
    const address = options.address ?? `staff.${run}@example.test`;
    const params = { ...(options.params ?? {}) };
    if (options.token !== undefined) {
      params.token_enc = (
        await sealed(paramColumn('token_enc'), refId ?? crypto.randomUUID(), options.token)
      ).toString('base64');
    }
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications
        (template_code, channel, locale, params, scheduled_for, recipient_kind, recipient_enc,
         recipient_hash, recipient_ref_id)
      VALUES (${code}, 'email', ${options.locale ?? 'en'}, ${owner.json(params as never)},
              '2000-01-01T00:00:00Z', ${options.kind ?? 'admin'},
              ${await sealed(RECIPIENT_COLUMN, refId ?? crypto.randomUUID(), address)},
              ${createHash('sha256').update(address).digest()}, ${refId})
      RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  const forMember = async (code: string) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for)
      VALUES (${memberId}, ${code}, 'email', 'en', '2000-01-01T00:00:00Z') RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  /** A non-member SMS row with a sealed number, dated 2000. */
  const smsRow = async (number: string, params: Record<string, unknown> = { code: '123456' }) => {
    const refId = crypto.randomUUID();
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications
        (template_code, channel, locale, params, scheduled_for, recipient_kind, recipient_enc,
         recipient_hash, recipient_ref_id)
      VALUES ('N97', 'sms', 'en', ${owner.json(params as never)}, '2000-01-01T00:00:00Z',
              'waitlist', ${await sealed(RECIPIENT_COLUMN, refId, number)},
              ${createHash('sha256').update(number).digest()}, ${refId})
      RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  /** A member row on any channel, dated 2000. */
  const memberRow = async (code: string, channel: string, params: Record<string, unknown> = {}) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO notifications (user_id, template_code, channel, locale, params, scheduled_for)
      VALUES (${memberId}, ${code}, ${channel}, 'en', ${owner.json(params as never)},
              '2000-01-01T00:00:00Z') RETURNING id`;
    made.push(row!.id);
    return row!.id;
  };

  const state = async (id: string) => {
    const [row] = await owner<
      {
        status: string;
        error: string | null;
        attempts: number;
        provider: string | null;
        provider_msg_id: string | null;
        sent: boolean;
        params: Record<string, unknown>;
      }[]
    >`SELECT status::text AS status, error, attempts, provider, provider_msg_id,
             sent_at IS NOT NULL AS sent, params FROM notifications WHERE id = ${id}`;
    return row!;
  };

  const deps = (overrides: Partial<DeliveryDeps> = {}) => {
    const recording = createRecordingSenders();
    return {
      emails: recording.emails,
      texts: recording.texts,
      deps: <DeliveryDeps>{
        sender: recording.email,
        smsSenders: { termii: recording.sms },
        smsVendor: () => Promise.resolve('termii'),
        cipher,
        consoleOrigin: CONSOLE,
        siteUrl: SITE,
        ...overrides,
      },
    };
  };

  const inTx: RunTx = (fn) => withWorkerTx(worker, fn);
  /** P-1420: the locale the row's delivered copy was written in, or null. */
  const copyLocaleOf = async (id: string) =>
    (
      await owner<{ copy_locale: string | null }[]>`
        SELECT copy_locale::text AS copy_locale FROM notifications WHERE id = ${id}`
    )[0]!.copy_locale;
  /**
   * Delivers this test's own rows only (`onlyNotificationIds`, P-0495): the claim otherwise takes
   * the oldest due row of the whole table, whatever other suites left queued.
   */
  const deliver = (d: DeliveryDeps, skip: string[] = []) =>
    deliverOne(inTx, { ...d, onlyNotificationIds: [...made] }, skip);
  /**
   * The job's own claim, with its order and locks, over this test's rows (P-1459): unfiltered, a
   * row another suite has due, dated earlier, would be taken first.
   */
  /**
   * The job's other steps, for a run of the whole job (P-1461): no other suite's broadcast, Resend
   * event or trusted-contact message; its notifications are scoped by `onlyNotificationIds`.
   */
  const onlyOurs = {
    broadcastIds: [],
    resendEventIds: [],
    trustedMessageIds: [],
    twilioStatusEventIds: [],
  };
  const deliverAny = (d: DeliveryDeps) =>
    deliverOne(inTx, { ...d, onlyNotificationIds: [...made] });

  test('migration 0024: the job runs every minute', async () => {
    const [row] = await owner<{ cron: string; is_active: boolean }[]>`
      SELECT cron, is_active FROM worker_jobs WHERE name = 'notifications.deliver'`;
    expect(row).toEqual({ cron: '* * * * *', is_active: true });
  });

  test('a staff e-mail: the sealed address and token opened, the link built, the secret cleared', async () => {
    const id = await other('N91', { params: { name: 'Ada' }, token: 'tok en/1' });
    const { emails, deps: d } = deps();
    expect(await deliver(d)).toEqual({
      id,
      templateCode: 'N91',
      channel: 'email',
      outcome: { kind: 'sent' },
    });
    expect(emails).toEqual([
      {
        to: `staff.${run}@example.test`,
        subject: 'Hello Ada',
        text: `Open ${CONSOLE}/invite/tok%20en%2F1 to join. It's yours.`,
        html: expect.any(String),
        idempotencyKey: `notification:${id}`,
      },
    ]);
    expect(await state(id)).toEqual({
      status: 'sent',
      error: null,
      attempts: 1,
      provider: 'recording',
      provider_msg_id: 'email-1',
      sent: true,
      params: { name: 'Ada' },
    });
    // A sent row is not taken again.
    expect((await deliver(d))?.id).not.toBe(id);
  });

  test('rule 14: a locale with no copy falls back to English, and the fallback is marked', async () => {
    const id = await other('N91', { params: { name: 'Bo' }, token: 't', locale: 'fr' });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
    expect(emails[0]?.subject).toBe('Hello Bo');
    expect((await state(id)).status).toBe('sent');
    // P-1420 (TRX-1195; GAP-MOD11-15): copy_locale is `en` while the row's locale is `fr`.
    expect(await copyLocaleOf(id)).toBe('en');
  });

  test("rule 14's mark (P-1420): own-locale copy is marked with it; a part that falls back marks the row en", async () => {
    // pcm has the title only: the body falls back, so the row is marked `en`.
    await owner`
      INSERT INTO i18n_strings (key, locale, value, is_icu, status)
      VALUES ('test.wrk01a.N91.title', 'pcm', 'How far {name}', true, 'published')`;
    const half = await other('N91', { params: { name: 'Bo' }, token: 't', locale: 'pcm' });
    const first = deps();
    expect((await deliver(first.deps))?.outcome).toEqual({ kind: 'sent' });
    expect(first.emails[0]?.subject).toBe('How far Bo');
    expect(await copyLocaleOf(half)).toBe('en');
    // With the body in pcm too, the row is marked pcm: no fallback.
    await owner`
      INSERT INTO i18n_strings (key, locale, value, is_icu, status)
      VALUES ('test.wrk01a.N91.body', 'pcm', 'Open {link} make you join.', true, 'published')`;
    const whole = await other('N91', { params: { name: 'Ada' }, token: 't', locale: 'pcm' });
    const second = deps();
    expect((await deliver(second.deps))?.outcome).toEqual({ kind: 'sent' });
    expect(await copyLocaleOf(whole)).toBe('pcm');
    // An en row is marked en (a row the worker does not render has no mark: the broadcast suite's
    // in-app rows).
    const english = await other('N91', { params: { name: 'Cy' }, token: 't' });
    const third = deps();
    expect((await deliver(third.deps))?.outcome).toEqual({ kind: 'sent' });
    expect(await copyLocaleOf(english)).toBe('en');
  });

  test("e-mail copy: the template's e-mail pair, as the A25 preview shows it (P-0285)", async () => {
    const id = await other(FIXTURE, { params: EMAIL_COPY_FIXTURE_PARAMS, locale: 'fr' });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
    // fr has no copy: the English e-mail pair (rule 14), not the title and body.
    expect({ subject: emails[0]?.subject, text: emails[0]?.text }).toEqual(
      EMAIL_COPY_FIXTURE_EXPECTED,
    );
    expect((await state(id)).status).toBe('sent');

    // Half the pair unpublished: both fall back to the title and body.
    await owner`UPDATE i18n_strings SET status = 'draft'
                 WHERE key = ${fixture.strings.emailSubject.key} AND locale = 'en'`;
    try {
      await other(FIXTURE, { params: EMAIL_COPY_FIXTURE_PARAMS });
      const second = deps();
      expect((await deliver(second.deps))?.outcome).toEqual({ kind: 'sent' });
      expect({ subject: second.emails[0]?.subject, text: second.emails[0]?.text }).toEqual(
        EMAIL_COPY_FIXTURE_FALLBACK,
      );
    } finally {
      await owner`UPDATE i18n_strings SET status = 'published'
                   WHERE key = ${fixture.strings.emailSubject.key} AND locale = 'en'`;
    }
  });

  test('(b) no copy, and (d) no link base: the row stays queued, untouched', async () => {
    const noCopy = await other('N92', { kind: 'contact' });
    const { emails, deps: d } = deps({ consoleOrigin: undefined });
    expect((await deliver(d))?.outcome).toEqual({ kind: 'waiting', reason: 'copy_missing' });
    const noBase = await other('N91', { params: { name: 'C' }, token: 't' });
    expect(await deliver(d, [noCopy])).toEqual({
      id: noBase,
      templateCode: 'N91',
      channel: 'email',
      outcome: { kind: 'waiting', reason: 'link_base_missing' },
    });
    expect(emails).toEqual([]);
    for (const id of [noCopy, noBase]) {
      expect(await state(id)).toMatchObject({ status: 'queued', attempts: 0, error: null });
    }
  });

  test('(c) no vendor key, or no field key: the row stays queued', async () => {
    const id = await other('N91', { params: { name: 'D' }, token: 't' });
    const refusing: EmailSender = {
      provider: 'resend',
      send: () => Promise.reject(new SenderError('resend', 'not_configured', { missing: ['X'] })),
    };
    expect((await deliver(deps({ sender: refusing }).deps))?.outcome).toEqual({
      kind: 'waiting',
      reason: 'sender_not_configured',
    });
    expect((await deliver(deps({ cipher: null }).deps))?.outcome).toEqual({
      kind: 'waiting',
      reason: 'field_key_missing',
    });
    expect(await state(id)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  test('(f) a non-member row with no source row is failed: recipient_unreadable', async () => {
    const id = await other('N91', { refId: null });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({ kind: 'failed', error: 'recipient_unreadable' });
    expect(emails).toEqual([]);
    expect(await state(id)).toMatchObject({ status: 'failed', attempts: 1 });
  });

  test('an address or a param the key cannot open is failed; the secret is cleared', async () => {
    const wrongKey = createFieldCipher(localMasterKeySource(new Uint8Array(32).fill(1)));
    const address = await other('N91', { params: { name: 'E' } });
    expect((await deliver(deps({ cipher: wrongKey }).deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'recipient_unreadable',
    });
    expect((await state(address)).status).toBe('failed');
    const param = await other('N91', { params: { name: 'E', token_enc: 42 } });
    expect((await deliver(deps().deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'params_unreadable',
    });
    expect(await state(param)).toMatchObject({ status: 'failed', params: { name: 'E' } });
    const forged = await other('N91', { params: { name: 'E', token_enc: 'AAAA' } });
    expect((await deliver(deps().deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'params_unreadable',
    });
    expect((await state(forged)).params).toEqual({ name: 'E' });
  });

  test('rule 13: a suppressed address is not sent; an unsubscribe stops marketing only', async () => {
    const address = `bounced.${run}@example.test`;
    await owner`INSERT INTO email_suppressions (email, reason) VALUES (${address}, 'hard_bounce')`;
    const id = await other('N91', { address, params: { name: 'F' }, token: 't' });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({
      kind: 'suppressed',
      reason: 'suppressed:hard_bounce',
    });
    expect(emails).toEqual([]);
    expect(await state(id)).toMatchObject({
      status: 'suppressed',
      error: 'suppressed:hard_bounce',
      attempts: 0,
      params: { name: 'F' },
    });
    const unsubscribed = `unsub.${run}@example.test`;
    await owner`INSERT INTO email_suppressions (email, reason)
                VALUES (${unsubscribed}, 'unsubscribe_marketing')`;
    await other('N91', { address: unsubscribed, params: { name: 'G' }, token: 't' });
    expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
  });

  // P-0828 (TRX-602): Resend's stored events, as the API's /webhooks/resend intake stores them
  // (verified, `received`, named by the Svix message id).
  const resendIds: string[] = [];
  /** This file's stored events (row ids): the Resend step takes these only (P-1461). */
  const resendRows: string[] = [];
  const resendEvent = async (type: string, data: Record<string, unknown>) => {
    const eventId = `msg_${run}_${crypto.randomUUID()}`;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('resend', ${eventId}, ${type}, true,
              ${JSON.stringify({ type, created_at: new Date().toISOString(), data })}::text::jsonb)
      RETURNING id::text AS id`;
    resendIds.push(eventId);
    resendRows.push(row!.id);
    return eventId;
  };
  const eventRow = async (eventId: string) =>
    (
      await owner<{ status: string; error: string | null; attempts: number }[]>`
        SELECT status, last_error AS error, attempts FROM webhook_events
         WHERE provider = 'resend' AND event_id = ${eventId}`
    )[0];
  const suppression = async (address: string) =>
    (
      await owner<{ reason: string }[]>`
        SELECT reason FROM email_suppressions WHERE email = ${address}`
    )[0]?.reason ?? null;
  const applyResend = () =>
    processResendEvents(
      (fn) => withWorkerTx(worker, fn),
      () => false,
      [...resendRows],
    );

  test('rule 13 (P-0828): a Resend hard bounce becomes a suppression, so the next e-mail to that address is not sent', async () => {
    const address = `bounce.p0828.${run}@example.test`;
    const event = await resendEvent('email.bounced', {
      email_id: 're_1',
      to: [address.toUpperCase()],
      bounce: { type: 'Permanent', subType: 'General', message: 'mailbox does not exist' },
    });
    expect((await applyResend()).suppressed).toBeGreaterThanOrEqual(1);
    expect(await eventRow(event)).toMatchObject({ status: 'processed', attempts: 1 });
    expect(await suppression(address)).toBe('hard_bounce');
    const [logged] = await owner<{ entry: unknown }[]>`
      SELECT attempt_log -> -1 AS entry FROM webhook_events
       WHERE provider = 'resend' AND event_id = ${event}`;
    expect(logged!.entry).toMatchObject({ outcome: 'suppressed' });
    const id = await other('N91', { address, params: { name: 'B' }, token: 't' });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({
      kind: 'suppressed',
      reason: 'suppressed:hard_bounce',
    });
    expect(emails).toEqual([]);
    expect((await state(id)).status).toBe('suppressed');
  });

  test('P-0828: a complaint suppresses; a soft or undetermined bounce does not; an unsubscribe is raised; run twice, nothing more', async () => {
    const complained = `complaint.p0828.${run}@example.test`;
    const soft = `soft.p0828.${run}@example.test`;
    const undetermined = `undetermined.p0828.${run}@example.test`;
    const unsubscribed = `unsub.p0828.${run}@example.test`;
    const manual = `manual.p0828.${run}@example.test`;
    await owner`INSERT INTO email_suppressions (email, reason)
                VALUES (${unsubscribed}, 'unsubscribe_marketing'), (${manual}, 'manual')`;
    const events = {
      complaint: await resendEvent('email.complained', { email_id: 're_2', to: [complained] }),
      soft: await resendEvent('email.bounced', {
        to: [soft],
        bounce: { type: 'Transient', subType: 'MailboxFull' },
      }),
      temporary: await resendEvent('email.bounced', {
        to: [soft],
        bounce: { type: 'Temporary', subType: 'MailboxFull' },
      }),
      undetermined: await resendEvent('email.bounced', {
        to: [undetermined],
        bounce: { type: 'Undetermined' },
      }),
      noType: await resendEvent('email.bounced', { to: [unsubscribed, manual] }),
      unreadable: await resendEvent('email.bounced', { email_id: 're_3' }),
    };
    const first = await applyResend();
    expect(first).toMatchObject({ unreadable: 1 });
    expect(first.soft_bounce).toBeGreaterThanOrEqual(3);
    expect([
      await suppression(complained),
      await suppression(soft),
      await suppression(undetermined),
      await suppression(unsubscribed),
      await suppression(manual),
    ]).toEqual(['complaint', null, null, 'hard_bounce', 'manual']);
    expect(await eventRow(events.soft)).toMatchObject({ status: 'processed' });
    expect(await eventRow(events.unreadable)).toMatchObject({
      status: 'failed',
      error: 'unreadable',
    });
    // Run again: every event was taken; nothing is claimed or written twice.
    expect(await applyResend()).toEqual({});
    for (const id of Object.values(events)) expect((await eventRow(id))?.attempts).toBe(1);
  });

  test('P-1461: onlyIds takes only those events; without it the oldest waiting event goes', async () => {
    const older = await resendEvent('email.complained', {
      to: [`older.p1461.${run}@example.test`],
    });
    const newer = await resendEvent('email.complained', {
      to: [`newer.p1461.${run}@example.test`],
    });
    const [olderRow, newerRow] = resendRows.slice(-2);
    const runTx: Parameters<typeof takeResendEvent>[0] = (fn) => withWorkerTx(worker, fn);
    expect(await takeResendEvent(runTx, [newerRow!])).toBe('suppressed');
    expect(await eventRow(newer)).toMatchObject({ status: 'processed' });
    expect(await eventRow(older)).toMatchObject({ status: 'received' });
    // The default is the job's: the oldest waiting event of the whole table. `older` dates from
    // -infinity, before any event another suite can leave.
    await owner`UPDATE webhook_events SET received_at = '-infinity' WHERE id = ${olderRow!}::uuid`;
    expect(await takeResendEvent(runTx)).toBe('suppressed');
    expect(await eventRow(older)).toMatchObject({ status: 'processed' });
  });

  test('P-0828: an event whose suppression always throws is marked failed by its kind and holds back none behind it (#801 review)', async () => {
    const poison = `poison.p0828.${run}@example.test`;
    const good = `good.p0828.${run}@example.test`;
    const fn = `t_p0828_refuse_${run.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
    await owner.unsafe(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.email = '${poison}' THEN RAISE EXCEPTION 'refused for the test'; END IF;
        RETURN NEW;
      END $$`);
    await owner.unsafe(
      `CREATE TRIGGER ${fn} BEFORE INSERT ON email_suppressions FOR EACH ROW EXECUTE FUNCTION ${fn}()`,
    );
    try {
      const bad = await resendEvent('email.bounced', { to: [poison] });
      const ok = await resendEvent('email.bounced', { to: [good] });
      const counts = await applyResend();
      expect(counts.failed).toBeGreaterThanOrEqual(1);
      expect(await eventRow(bad)).toMatchObject({
        status: 'failed',
        error: 'P0001',
        attempts: 1,
      });
      expect(await eventRow(ok)).toMatchObject({ status: 'processed', attempts: 1 });
      expect([await suppression(poison), await suppression(good)]).toEqual([null, 'hard_bounce']);
      // Not claimed again.
      expect((await applyResend()).failed ?? 0).toBe(0);
    } finally {
      await owner.unsafe(`DROP TRIGGER IF EXISTS ${fn} ON email_suppressions`);
      await owner.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
    }
  });

  test("rules 4 and 5: a member's e-mail follows the category default or their switch", async () => {
    const off = await forMember('N93');
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({ kind: 'suppressed', reason: 'preference_off' });
    expect((await state(off)).status).toBe('suppressed');
    await owner`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
                VALUES (${memberId}, 'likes', 'email', true)`;
    try {
      const on = await forMember('N93');
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect(emails).toEqual([
        {
          to: `member.${run}@example.test`,
          subject: 'Likes',
          text: 'Someone liked you.',
          html: expect.any(String),
          idempotencyKey: `notification:${on}`,
        },
      ]);
    } finally {
      await owner`DELETE FROM notification_preferences WHERE user_id = ${memberId}`;
    }
  });

  describe('List-Unsubscribe (P-0612, GAP-MOD11-07)', () => {
    const API = 'https://api.example.test';
    /** An optional category no seed or other template touches: e-mail, not required. */
    const OPTIONAL = `t612_${run}`;
    const tokensOf = async () => {
      const [row] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE user_id = ${memberId}`;
      return row!.n;
    };
    /**
     * N93 (e-mail, not required) moved into OPTIONAL for the test, the member's e-mail switched on
     * for it and for news and likes; all put back after. Every test holds the shared lock.
     */
    const withOptional = async <T>(work: () => Promise<T>) => {
      await owner`INSERT INTO notification_categories (key, label_key, default_email, sort)
                  VALUES (${OPTIONAL}, 'ncat.likes', true, 99) ON CONFLICT DO NOTHING`;
      await owner`UPDATE notification_templates SET category_key = ${OPTIONAL} WHERE code = 'N93'`;
      await owner`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
                  VALUES (${memberId}, 'news', 'email', true), (${memberId}, 'likes', 'email', true)`;
      try {
        return await work();
      } finally {
        await owner`DELETE FROM notification_preferences WHERE user_id = ${memberId}`;
        await owner`DELETE FROM email_unsubscribe_tokens WHERE user_id = ${memberId}`;
        if (made.length > 0) await owner`DELETE FROM notifications WHERE id IN ${owner(made)}`;
        made.length = 0;
        await owner`UPDATE notification_templates SET category_key = 'likes' WHERE code = 'N93'`;
        await owner`DELETE FROM notification_categories WHERE key = ${OPTIONAL}`;
      }
    };

    test('optional e-mail: one fresh link per e-mail, its hash stored, the token only in the header', async () => {
      await withOptional(async () => {
        const id = await forMember('N93');
        const { emails, deps: d } = deps({ apiUrl: API });
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        const headers = (emails[0] as { headers?: Record<string, string> }).headers!;
        expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
        const match =
          /^<https:\/\/api\.example\.test\/public\/v1\/email\/unsubscribe\?token=([A-Za-z0-9_-]{43})>$/.exec(
            headers['List-Unsubscribe']!,
          );
        expect(match).not.toBeNull();
        const token = match![1]!;
        const [stored] = await owner<{ category_key: string; days: number }[]>`
          SELECT category_key, round(extract(epoch FROM expires_at - created_at) / 86400)::int AS days
            FROM email_unsubscribe_tokens
           WHERE token_hash = ${createHash('sha256').update(token).digest()}
             AND user_id = ${memberId}`;
        expect(stored).toEqual({ category_key: OPTIONAL, days: 60 });
        // The raw token is nowhere but the header: not in the row, its params or its error.
        const [row] = await owner<{ text: string }[]>`
          SELECT row_to_json(n)::text AS text FROM notifications n WHERE id = ${id}`;
        expect(row!.text).not.toContain(token);
        // A second e-mail gets its own link.
        await forMember('N93');
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        expect(await tokensOf()).toBe(2);
        const second = (emails[1] as { headers?: Record<string, string> }).headers!;
        expect(second['List-Unsubscribe']).not.toBe(headers['List-Unsubscribe']);
      });
    });

    test('required and transactional e-mail: no header and no token; marketing without consent never goes', async () => {
      await withOptional(async () => {
        const { emails, deps: d } = deps({ apiUrl: API });
        // Security (transactional), its e-mail required.
        await memberRow(FIXTURE, 'email', { name: 'Ada' });
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        // Likes: N99 requires e-mail, so the category's e-mail cannot be switched off by a link.
        await forMember('N99');
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        expect(emails).toHaveLength(2);
        for (const email of emails)
          expect((email as { headers?: unknown }).headers).toBeUndefined();
        // News (marketing) to a member with no marketing consent: settled suppressed (P-1487), and
        // no link is minted. A consented member's waits under v1 (the P-1487 tests below).
        await forMember('N94');
        expect((await deliver(d))?.outcome).toEqual({
          kind: 'suppressed',
          reason: MARKETING_CONSENT_WITHDRAWN,
        });
        expect(await tokensOf()).toBe(0);
      });
    });

    test('a transactional category with no template requiring e-mail: no header, no token', async () => {
      await withOptional(async () => {
        // Only `is_transactional` can refuse it: N93 does not require e-mail and nothing else in
        // the category does.
        await owner`UPDATE notification_categories SET is_transactional = true WHERE key = ${OPTIONAL}`;
        const { emails, deps: d } = deps({ apiUrl: API });
        await forMember('N93');
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
        expect(await tokensOf()).toBe(0);
      });
    });

    test('mail to a non-member gets no header', async () => {
      await withOptional(async () => {
        const { emails, deps: d } = deps({ apiUrl: API });
        await other('N93', { kind: 'contact' });
        await deliver(d);
        expect(emails).toHaveLength(1);
        expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
        expect(await tokensOf()).toBe(0);
      });
    });

    test('no PUBLIC_API_URL: sent without the header, no token, the run told', async () => {
      await withOptional(async () => {
        await forMember('N93');
        let missing = 0;
        const { emails, deps: d } = deps({ unsubscribeBaseMissing: () => (missing += 1) });
        expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
        expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
        expect(missing).toBe(1);
        expect(await tokensOf()).toBe(0);
      });
    });
  });

  describe('P-1487 (TRX-1262): a marketing row goes out only while the member consents', () => {
    // `consent_records` is append-only, so a member given consent rows here stays (synthetic,
    // run-tagged), as in aws-face-ref's test; their notification rows go with `made`.
    const suppressedAddresses: string[] = [];
    afterEach(async () => {
      if (suppressedAddresses.length > 0) {
        await owner`DELETE FROM email_suppressions WHERE email IN ${owner(suppressedAddresses)}`;
        suppressedAddresses.length = 0;
      }
    });

    /** A member whose marketing consent rows are `actions`, oldest first; with their address. */
    const marketer = async (...actions: ('granted' | 'withdrawn')[]) => {
      const email = `marketing.${run}.${crypto.randomUUID().slice(0, 8)}@example.test`;
      const [member] = await owner<{ id: string }[]>`
        INSERT INTO users (email) VALUES (${email}) RETURNING id`;
      for (const [index, action] of actions.entries()) {
        await owner`
          INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
          VALUES (${member!.id}, 'marketing', ${action}, 'test', 'LG6',
                  now() - make_interval(mins => ${60 - index}))`;
      }
      return { id: member!.id, email };
    };
    /** A queued row of `code` for the member on `channel`, dated 2000 (as the fan-out writes). */
    const rowFor = async (userId: string, channel: string, code = 'N94') => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO notifications (user_id, template_code, channel, locale, scheduled_for)
        VALUES (${userId}, ${code}, ${channel}, 'en', '2000-01-01T00:00:00Z') RETURNING id`;
      made.push(row!.id);
      return row!.id;
    };
    /** Delivers each of `ids` alone; the outcome and the row's end state of each. */
    const settleEach = async (d: DeliveryDeps, ids: string[]) => {
      const out: Record<string, unknown>[] = [];
      for (const id of ids) {
        const delivered = await deliverOne(inTx, { ...d, onlyNotificationIds: [id] });
        const row = await state(id);
        out.push({
          outcome: delivered?.outcome,
          status: row.status,
          error: row.error,
          attempts: row.attempts,
          sent: row.sent,
        });
      }
      return out;
    };

    test('withdrawn after the fan-out: every channel is settled suppressed, nothing sent', async () => {
      const member = await marketer('granted', 'withdrawn');
      const { emails, deps: d } = deps();
      const ids = [
        await rowFor(member.id, 'email'),
        await rowFor(member.id, 'push'),
        await rowFor(member.id, 'in_app'),
      ];
      const suppressed = {
        outcome: { kind: 'suppressed', reason: MARKETING_CONSENT_WITHDRAWN },
        status: 'suppressed',
        error: MARKETING_CONSENT_WITHDRAWN,
        attempts: 0,
        sent: false,
      };
      expect(await settleEach(d, ids)).toEqual([suppressed, suppressed, suppressed]);
      expect(emails).toHaveLength(0);
      const [inbox] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM inbox_items WHERE user_id = ${member.id}`;
      expect(inbox!.n).toBe(0);
    });

    test('never consented is the same; a re-grant after a withdrawal waits under v1, untouched', async () => {
      const never = await marketer();
      const again = await marketer('granted', 'withdrawn', 'granted');
      const { deps: d } = deps();
      const [none, regranted] = await settleEach(d, [
        await rowFor(never.id, 'push'),
        await rowFor(again.id, 'push'),
      ]);
      expect(none).toMatchObject({ status: 'suppressed', error: MARKETING_CONSENT_WITHDRAWN });
      expect(regranted).toEqual({
        outcome: { kind: 'waiting', reason: 'marketing_not_in_v1' },
        status: 'queued',
        error: null,
        attempts: 0,
        sent: false,
      });
    });

    test('an e-mail unsubscribe (link) stops the marketing e-mail, consent or not; push still waits', async () => {
      // The link switches the category's e-mail off and lists the address (suppress_marketing_email).
      const linked = await marketer('granted');
      await owner`
        INSERT INTO email_suppressions (email, reason) VALUES (${linked.email}, 'unsubscribe_marketing')`;
      suppressedAddresses.push(linked.email);
      // News e-mail is off by default; a member who turned it on and later off again, with no
      // suppression entry: preference_off, as deliverEmail gives it. One who keeps it on waits.
      const switched = await marketer('granted');
      const kept = await marketer('granted');
      const emailSwitch = (userId: string, enabled: boolean) => owner`
        INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
        VALUES (${userId}, 'news', 'email', ${enabled})
        ON CONFLICT (user_id, category_key, channel) DO UPDATE SET enabled = EXCLUDED.enabled`;
      await emailSwitch(switched.id, true);
      await emailSwitch(switched.id, false);
      await emailSwitch(kept.id, true);
      const { emails, deps: d } = deps();
      const results = await settleEach(d, [
        await rowFor(linked.id, 'email'),
        await rowFor(linked.id, 'push'),
        await rowFor(switched.id, 'email'),
        await rowFor(kept.id, 'email'),
      ]);
      expect(results.map((r) => [r.status, r.error])).toEqual([
        ['suppressed', 'suppressed:unsubscribe_marketing'],
        ['queued', null],
        ['suppressed', 'preference_off'],
        // The positive control: consent, no suppression, e-mail on: held by v1 only.
        ['queued', null],
      ]);
      expect(emails).toHaveLength(0);
    });

    test("a member's other mail is not marketing: a withdrawal does not touch it", async () => {
      const member = await marketer('granted', 'withdrawn');
      const { emails, deps: d } = deps();
      // N99: likes, e-mail required.
      const [row] = await settleEach(d, [await rowFor(member.id, 'email', 'N99')]);
      expect(row).toMatchObject({ outcome: { kind: 'sent' }, status: 'sent' });
      expect(emails).toHaveLength(1);
    });
  });

  describe('the waitlist unsubscribe (P-1178, TRX-952, GAP-MOD15-24)', () => {
    const API = 'https://api.example.test';
    const entries: string[] = [];
    /** A confirmed waitlist entry of a synthetic address; removed after with its links. */
    const waitlistEntry = async (n: number) => {
      const [row] = await owner<{ id: string }[]>`
        INSERT INTO waitlist_entries (channel, identifier_hash, identifier_enc, city_text, country,
                                      status, consented_at, confirmed_at)
        VALUES ('email', ${createHash('sha256').update(`wl.${run}.${n}`).digest()},
                ${Buffer.from('sealed')}, ${`Fx Town ${run}`}, 'NG', 'confirmed', now(), now())
        RETURNING id::text AS id`;
      entries.push(row!.id);
      return row!.id;
    };
    const tokensOf = async (entryId: string) => {
      const [row] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM waitlist_unsubscribe_tokens WHERE entry_id = ${entryId}::uuid`;
      return row!.n;
    };
    const toEntry = (
      code: string,
      entryId: string,
      params: Record<string, unknown>,
      token?: string,
    ) =>
      other(code, {
        kind: 'waitlist',
        refId: entryId,
        address: `wl.${run}.${entryId.slice(0, 8)}@example.test`,
        params,
        ...(token === undefined ? {} : { token }),
      });
    afterEach(async () => {
      if (entries.length > 0) {
        await owner`DELETE FROM notifications WHERE recipient_ref_id IN ${owner(entries)}`;
        await owner`DELETE FROM waitlist_entries WHERE id IN ${owner(entries)}`;
      }
      entries.length = 0;
    });

    test('W02 carries a fresh link for its entry, its hash stored, the token only in the header', async () => {
      const entryId = await waitlistEntry(1);
      const id = await toEntry('W02', entryId, { city: 'Accra' });
      const { emails, deps: d } = deps({ apiUrl: API });
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      const headers = (emails[0] as { headers?: Record<string, string> }).headers!;
      expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
      const match =
        /^<https:\/\/api\.example\.test\/public\/v1\/waitlist\/unsubscribe\?token=([A-Za-z0-9_-]{43})>$/.exec(
          headers['List-Unsubscribe']!,
        );
      expect(match).not.toBeNull();
      const token = match![1]!;
      const [stored] = await owner<{ entry: string; days: number }[]>`
        SELECT entry_id::text AS entry,
               round(extract(epoch FROM expires_at - created_at) / 86400)::int AS days
          FROM waitlist_unsubscribe_tokens
         WHERE token_hash = ${createHash('sha256').update(token).digest()}`;
      expect(stored).toEqual({ entry: entryId, days: 60 });
      const [row] = await owner<{ text: string }[]>`
        SELECT row_to_json(n)::text AS text FROM notifications n WHERE id = ${id}`;
      expect(row!.text).not.toContain(token);
      // No member link is minted for a waitlist e-mail.
      const [member] = await owner<{ n: number }[]>`
        SELECT count(*)::int AS n FROM email_unsubscribe_tokens WHERE user_id = ${memberId}`;
      expect(member!.n).toBe(0);
    });

    test('W01, the double opt-in, carries no header and mints no link', async () => {
      const entryId = await waitlistEntry(2);
      // W01's link carries its confirmation token (`/waitlist/confirm?token=:token`, 0200).
      await toEntry('W01', entryId, { code: '123456' }, 'confirm-token');
      const { emails, deps: d } = deps({ apiUrl: API });
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
      expect(await tokensOf(entryId)).toBe(0);
    });

    test('an entry that left the list gets no further waitlist mail: suppressed, nothing sent', async () => {
      const entryId = await waitlistEntry(3);
      await owner`UPDATE waitlist_entries SET unsubscribed_at = now() WHERE id = ${entryId}::uuid`;
      const w02 = await toEntry('W02', entryId, { city: 'Accra' });
      const { emails, deps: d } = deps({ apiUrl: API });
      expect((await deliver(d))?.outcome).toEqual({
        kind: 'suppressed',
        reason: 'waitlist_unsubscribed',
      });
      expect(emails).toEqual([]);
      expect(await state(w02)).toMatchObject({
        status: 'suppressed',
        error: 'waitlist_unsubscribed',
      });
      expect(await tokensOf(entryId)).toBe(0);
      // A confirmed rejoin clears it (0342's waitlist_confirm): the next mail goes again.
      await owner`UPDATE waitlist_entries SET unsubscribed_at = NULL WHERE id = ${entryId}::uuid`;
      await toEntry('W02', entryId, { city: 'Accra' });
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect(emails).toHaveLength(1);
    });

    test("a rejoin's W01 reaches an entry still marked as left; its W02 is still suppressed", async () => {
      // A rejoin is a fresh double opt-in: the mark stays until W01's link is confirmed.
      const entryId = await waitlistEntry(5);
      await owner`UPDATE waitlist_entries SET unsubscribed_at = now() WHERE id = ${entryId}::uuid`;
      await toEntry('W01', entryId, { code: '123456' }, 'rejoin-token');
      const { emails, deps: d } = deps({ apiUrl: API });
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
      await toEntry('W02', entryId, { city: 'Accra' });
      expect((await deliver(d))?.outcome).toEqual({
        kind: 'suppressed',
        reason: 'waitlist_unsubscribed',
      });
      expect(emails).toHaveLength(1);
    });

    test('no PUBLIC_API_URL: W02 goes without the header, no link, the run told', async () => {
      const entryId = await waitlistEntry(4);
      await toEntry('W02', entryId, { city: 'Accra' });
      let missing = 0;
      const { emails, deps: d } = deps({ unsubscribeBaseMissing: () => (missing += 1) });
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect((emails[0] as { headers?: unknown }).headers).toBeUndefined();
      expect(missing).toBe(1);
      expect(await tokensOf(entryId)).toBe(0);
    });
  });

  test('the claim takes the oldest due row first', async () => {
    const later = await other('N93');
    const earlier = await other('N93');
    await owner`UPDATE notifications SET scheduled_for = '1999-06-01T00:00:00Z' WHERE id = ${later}`;
    await owner`UPDATE notifications SET scheduled_for = '1999-01-01T00:00:00Z' WHERE id = ${earlier}`;
    const { deps: d } = deps();
    expect((await deliverAny(d))?.id).toBe(earlier);
    expect((await deliverAny(d))?.id).toBe(later);
  });

  test('a row another run holds is skipped, not waited for', async () => {
    const held = await other('N93');
    const free = await other('N93');
    await owner`UPDATE notifications SET scheduled_for = '1998-01-01T00:00:00Z' WHERE id = ${held}`;
    await owner`UPDATE notifications SET scheduled_for = '1998-06-01T00:00:00Z' WHERE id = ${free}`;
    const { deps: d } = deps();
    await owner.begin(async (tx) => {
      await tx`SELECT 1 FROM notifications WHERE id = ${held} FOR UPDATE`;
      expect((await deliverAny(d))?.id).toBe(free);
    });
    expect((await state(held)).status).toBe('queued');
  });

  test('rule 13: a sealed address is matched case-folded against the suppression list', async () => {
    const address = `cased.${run}@example.test`;
    await owner`INSERT INTO email_suppressions (email, reason) VALUES (${address}, 'complaint')`;
    await other('N93', { address: `Cased.${run}@Example.TEST` });
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({
      kind: 'suppressed',
      reason: 'suppressed:complaint',
    });
    expect(emails).toEqual([]);
  });

  test("rule 4: a required e-mail is sent even when the member's switch is off", async () => {
    await owner`INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
                VALUES (${memberId}, 'likes', 'email', false)`;
    try {
      await memberRow('N99', 'email');
      const { emails, deps: d } = deps();
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect(emails).toHaveLength(1);
    } finally {
      await owner`DELETE FROM notification_preferences WHERE user_id = ${memberId}`;
    }
  });

  test('the e-mail has the NT3 layout as its HTML twin; the legal line only with all three values', async () => {
    // P-0339: the text part is unchanged; the HTML carries the heading, the body, the button to
    // the built link and the footer. Fake legal values only (GAP-MOD11-70), restored after.
    const keys = ['email.footer.legal_name', 'email.footer.registration', 'email.footer.address'];
    const before = await owner<{ key: string; value: unknown }[]>`
      SELECT key, value FROM remote_config WHERE key IN ${owner(keys)}`;
    const set = (values: string[]) =>
      Promise.all(
        keys.map(
          (key, index) =>
            owner`UPDATE remote_config SET value = ${owner.json(values[index] ?? '')} WHERE key = ${key}`,
        ),
      );
    try {
      await set(['', '', '']);
      await other('N91', { params: { name: 'Ada' }, token: 'tok 2' });
      const first = deps();
      expect((await deliver(first.deps))?.outcome).toEqual({ kind: 'sent' });
      const html = first.emails[0]?.html ?? '';
      expect(first.emails[0]?.text).toBe(`Open ${CONSOLE}/invite/tok%202 to join. It's yours.`);
      expect(html).toContain('>Hello Ada</h1>');
      expect(html).toContain(`href="${CONSOLE}/invite/tok%202"`);
      expect(html).toContain('>Open 1minitman</a>');
      expect(html).toContain('1minitman never asks for your password or card details by email.');
      expect(html).not.toContain('text-transform:uppercase');

      await set(['Example Test Ltd', 'No. 0000000', '1 Test Street, Testville']);
      await other('N91', { params: { name: 'Ada' }, token: 'tok 3' });
      const second = deps();
      expect((await deliver(second.deps))?.outcome).toEqual({ kind: 'sent' });
      expect(second.emails[0]?.html).toContain('Example Test Ltd</span> · No. 0000000');
      expect(second.emails[0]?.html).toContain('1 Test Street, Testville');
    } finally {
      for (const row of before) {
        await owner`UPDATE remote_config SET value = ${owner.json(row.value as string)} WHERE key = ${row.key}`;
      }
    }
  });

  test('a non-member is sent an optional e-mail whose category is off by default for members', async () => {
    // N93's category (likes) defaults e-mail off: a member is suppressed (rules 4 and 5 above),
    // but a non-member has no switch, so the row is sent.
    await other('N93');
    const { emails, deps: d } = deps();
    expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
    expect(emails).toHaveLength(1);
  });

  test('marketing waits for its slice; plural copy is sent; malformed copy waits; a missing value fails', async () => {
    await other('N94', { kind: 'contact' });
    const { emails, deps: d } = deps();
    const marketing = await deliver(d);
    expect(marketing?.outcome).toEqual({ kind: 'waiting', reason: 'marketing_not_in_v1' });
    // GAP-MOD11-19 (P-0337): plural copy renders, with the copy's plural rules.
    await other('N95', { kind: 'contact', params: { count: 3 } });
    expect((await deliver(d, [marketing!.id]))?.outcome).toEqual({ kind: 'sent' });
    expect(emails.map(({ text }) => text)).toEqual(['3 days']);
    const plural = await other('N95', { kind: 'contact', params: { count: 1 }, locale: 'fr' });
    const malformed = await deliver(d, [marketing!.id]);
    expect(malformed?.outcome).toEqual({ kind: 'waiting', reason: 'copy_unrenderable' });
    expect(await state(plural)).toMatchObject({ status: 'queued', attempts: 0 });
    const missing = await other('N96', { kind: 'contact' });
    expect((await deliver(d, [marketing!.id, malformed!.id]))?.outcome).toEqual({
      kind: 'failed',
      error: 'render_failed:nobody',
    });
    expect(await state(missing)).toMatchObject({ status: 'failed', attempts: 1 });
  });

  test('a link path naming a value the row lacks fails', async () => {
    await other('N91', { params: { name: 'H' } });
    expect((await deliver(deps().deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'render_failed:token',
    });
  });

  test('a vendor refusal is one attempt, failed with the failure kind only (GAP-MOD11-08)', async () => {
    const id = await other('N91', { params: { name: 'I' }, token: 't' });
    const rejecting: EmailSender = {
      provider: 'resend',
      send: () => Promise.reject(new SenderError('resend', 'unavailable', { status: 503 })),
    };
    expect((await deliver(deps({ sender: rejecting }).deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'resend send unavailable (503)',
    });
    expect(await state(id)).toMatchObject({ status: 'failed', attempts: 1, params: { name: 'I' } });
    await other('N91', { params: { name: 'J' }, token: 't' });
    const throwing: EmailSender = { provider: 'x', send: () => Promise.reject(new Error('boom')) };
    expect((await deliver(deps({ sender: throwing }).deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'send_failed',
    });
  });

  test('an SMS: the sealed number opened, the body alone rendered with its link', async () => {
    const id = await smsRow('+2348000000001');
    const { texts, deps: d } = deps();
    expect(await deliver(d)).toEqual({
      id,
      templateCode: 'N97',
      channel: 'sms',
      outcome: { kind: 'sent' },
    });
    expect(texts).toEqual([
      { to: '+2348000000001', body: `Code 123456: ${SITE}/waitlist/confirm` },
    ]);
    expect(await state(id)).toMatchObject({ status: 'sent', attempts: 1, provider: 'recording' });
  });

  test('SMS: a member row waits, a bad number fails, no Termii waits', async () => {
    const member = await memberRow('N97', 'sms', { code: '1' });
    expect((await deliver(deps().deps))?.outcome).toEqual({
      kind: 'waiting',
      reason: 'member_sms_not_in_v1',
    });
    expect((await state(member)).status).toBe('queued');
    made.splice(made.indexOf(member), 1);
    await owner`DELETE FROM notifications WHERE id = ${member}`;

    const bad = await smsRow('0800 000 0000');
    expect((await deliver(deps().deps))?.outcome).toEqual({
      kind: 'failed',
      error: 'recipient_invalid',
    });
    expect((await state(bad)).status).toBe('failed');

    const waiting = await smsRow('+2348000000002');
    expect((await deliver(deps({ smsSenders: {} }).deps))?.outcome).toEqual({
      kind: 'waiting',
      reason: 'sender_not_configured',
    });
    expect(await state(waiting)).toMatchObject({ status: 'queued', attempts: 0 });
  });

  test('in-app: the inbox row written without secrets, whatever the e-mail switch', async () => {
    await owner`
      INSERT INTO notification_preferences (user_id, category_key, channel, enabled)
      VALUES (${memberId}, 'likes', 'email', false)`;
    const id = await memberRow('N98', 'in_app', { count: 2, secret_enc: 'c2VhbGVk' });
    // P-1033 (TRX-809): the row's actor (here the member themself, the one fixture at hand) is
    // copied to the inbox row, which a block deletes by it.
    await owner`UPDATE notifications SET actor_user_id = ${memberId} WHERE id = ${id}`;
    expect(await deliver(deps().deps)).toEqual({
      id,
      templateCode: 'N98',
      channel: 'in_app',
      outcome: { kind: 'sent' },
      inboxOf: memberId,
    });
    const items = await owner<
      { template_code: string; params: unknown; deep_link: string; actor: string | null }[]
    >`
      SELECT template_code, params, deep_link, actor_user_id::text AS actor
        FROM inbox_items WHERE user_id = ${memberId}`;
    expect([...items]).toEqual([
      { template_code: 'N98', params: { count: 2 }, deep_link: 'D16', actor: memberId },
    ]);
    expect(await state(id)).toMatchObject({
      status: 'sent',
      attempts: 1,
      provider: null,
      sent: true,
      params: { count: 2 },
    });
    await owner`DELETE FROM notification_preferences WHERE user_id = ${memberId}`;
  });

  test('P-0828: a failing Resend step is logged by its kind and stops no mail', async () => {
    const id = await other('N91', { params: { name: 'I' }, token: 't' });
    const recording = createRecordingSenders();
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      only: onlyOurs,
      settings: () => ({
        onlyNotificationIds: [...made],
        sender: recording.email,
        smsSenders: { termii: recording.sms },
        smsVendor: () => Promise.resolve('termii'),
        cipher,
        consoleOrigin: CONSOLE,
        siteUrl: SITE,
      }),
      runMs: 2_000,
      pollMs: 1,
      now: () => (clock += 10),
      resendEvents: () => Promise.reject(new TypeError('a bad webhook row')),
    });
    await job.handle({}, { database: worker, logger });
    expect(recording.emails.map((e) => e.idempotencyKey)).toContain(`notification:${id}`);
    expect((await state(id)).status).toBe('sent');
    expect(logger.lines).toContainEqual(
      expect.objectContaining({
        message: 'resend events not applied',
        fields: { error: 'TypeError' },
      }),
    );
  });

  test('P-1005: the run reads vendors.default.timeout_ms and builds its senders with it', async () => {
    const [seed] = await owner<{ value: unknown }[]>`
      SELECT value FROM remote_config WHERE key = 'vendors.default.timeout_ms'`;
    const given: (number | undefined)[] = [];
    const recording = createRecordingSenders();
    try {
      await owner`UPDATE remote_config SET value = '4321'::jsonb
                   WHERE key = 'vendors.default.timeout_ms'`;
      let clock = 0;
      const job = createNotificationsDeliver({
        only: onlyOurs,
        settings: (sendTimeoutMs) => {
          given.push(sendTimeoutMs);
          return {
            onlyNotificationIds: [...made],
            sender: recording.email,
            smsSenders: { termii: recording.sms },
            smsVendor: () => Promise.resolve('termii'),
            cipher,
            consoleOrigin: CONSOLE,
            siteUrl: SITE,
          };
        },
        runMs: 50,
        pollMs: 1,
        now: () => (clock += 10),
      });
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(given).toEqual([4321]);
    } finally {
      await owner`UPDATE remote_config SET value = ${JSON.stringify(seed!.value)}::text::jsonb
                   WHERE key = 'vendors.default.timeout_ms'`;
    }
  });

  test('rule 23 (P-0774): the job logs no message body, no code and no token, whether a row is sent or left waiting', async () => {
    const token = `tok-${crypto.randomUUID()}`;
    const name = `Name${run}`;
    const sent = await other('N91', { params: { name }, token });
    const code = String(100000 + Math.floor(Math.random() * 899999));
    const refused = await other('N97', { params: { code } });
    const recording = createRecordingSenders();
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      only: onlyOurs,
      settings: () => ({
        onlyNotificationIds: [...made],
        sender: recording.email,
        smsSenders: { termii: recording.sms },
        smsVendor: () => Promise.resolve('termii'),
        cipher,
        consoleOrigin: CONSOLE,
        siteUrl: SITE,
      }),
      runMs: 2_000,
      pollMs: 1,
      now: () => (clock += 10),
    });
    await job.handle({}, { database: worker, logger });
    expect(recording.emails.map((e) => e.idempotencyKey)).toContain(`notification:${sent}`);
    // The code row is taken by the run (sent, or left waiting): either way its code is not logged.
    expect(await state(refused)).toBeDefined();
    const text = JSON.stringify(logger.lines);
    for (const secret of [
      token,
      encodeURIComponent(token),
      name,
      code,
      'to join',
      '@example.test',
    ]) {
      expect({ secret, logged: text.includes(secret) }).toEqual({ secret, logged: false });
    }
  });

  test('the job drains due rows, polls, and logs counts and waiting templates once', async () => {
    const sent = await other('N91', { params: { name: 'K' }, token: 't' });
    const inApp = await memberRow('N98', 'in_app');
    const signalled: string[] = [];
    let closed = 0;
    const signal: InboxSignal = {
      changed: async (userId) => {
        signalled.push(userId);
        throw new Error('redis down');
      },
      close: () => {
        closed += 1;
      },
    };
    await other('N92', { kind: 'contact' });
    const failed = await other('N91', { refId: null });
    const recording = createRecordingSenders();
    const logger = recordingLogger();
    let clock = 0;
    const job = createNotificationsDeliver({
      only: onlyOurs,
      settings: () => ({
        onlyNotificationIds: [...made],
        sender: recording.email,
        smsSenders: { termii: recording.sms },
        smsVendor: () => Promise.resolve('termii'),
        inbox: signal,
        cipher,
        consoleOrigin: CONSOLE,
        siteUrl: SITE,
      }),
      // Enough turns to drain its rows, then poll (sleep) until the run ends.
      runMs: 2_000,
      pollMs: 1,
      now: () => (clock += 10),
    });
    await job.handle({}, { database: worker, logger });
    expect(recording.emails.map((e) => e.idempotencyKey)).toContain(`notification:${sent}`);
    expect((await state(sent)).status).toBe('sent');
    const text = JSON.stringify(logger.lines);
    expect(text).toContain('notifications left queued');
    expect(text).toContain('N92');
    expect(text).toContain(failed);
    expect(text).toContain('notifications delivered');
    expect(text).not.toContain('@example.test');
    // The inbox signal ran after the commit; its failure is logged with the row's id only.
    expect(signalled).toContain(memberId);
    expect(text).toContain('inbox signal failed');
    expect(text).toContain(inApp);
    expect(text).toContain('waiting_by_reason');
    expect(closed).toBe(1);
    // A stopped worker ends the run at once.
    const stopped = new AbortController();
    stopped.abort();
    const quiet = recordingLogger();
    await job.handle({}, { database: worker, logger: quiet, signal: stopped.signal });
    expect(quiet.lines).toEqual([]);
  });
  describe('SMS at most once (TRX-158)', () => {
    /** A sender that counts its calls and records nothing else. */
    const counting = (provider: string) => {
      const calls: string[] = [];
      const sender: SmsSender = {
        provider,
        send: (message) => {
          calls.push(message.to);
          return Promise.resolve({ provider, providerMessageId: `${provider}-${calls.length}` });
        },
      };
      return { calls, sender };
    };
    /** Runs the first transaction, then dies before the result is written, as a killed run does. */
    const dyingAfterSend = (): RunTx => {
      let turns = 0;
      return (fn) => {
        turns += 1;
        return turns > 1 ? Promise.reject(new Error('worker killed')) : withWorkerTx(worker, fn);
      };
    };
    const lease = async (id: string) => {
      const [row] = await owner<{ ahead: boolean }[]>`
        SELECT scheduled_for > now() + interval '4 minutes' AS ahead FROM notifications WHERE id = ${id}`;
      return row!.ahead;
    };
    const endLease = (id: string) =>
      owner`UPDATE notifications SET scheduled_for = '2000-01-01T00:00:00Z' WHERE id = ${id}`;

    test("the lease outlasts a send: longer than the senders' timeout, which bounds every send", () => {
      expect(SMS_SEND_TIMEOUT_MS).toBe(DEFAULT_SEND_TIMEOUT_MS);
      expect(SMS_LEASE_MS).toBeGreaterThan(SMS_SEND_TIMEOUT_MS);
    });

    test('a run that dies after the send: leased, then failed unknown, never sent again', async () => {
      const id = await smsRow('+2348000000003');
      const termii = counting('termii');
      const d = deps({ smsSenders: { termii: termii.sender } }).deps;
      await expect(
        deliverOne(dyingAfterSend(), { ...d, onlyNotificationIds: [id] }),
      ).rejects.toThrow('worker killed');
      expect(termii.calls).toHaveLength(1);
      expect(await state(id)).toMatchObject({
        status: 'queued',
        attempts: 1,
        provider: 'termii',
        provider_msg_id: null,
      });
      // Inside the lease no run takes the row.
      expect(await lease(id)).toBe(true);
      expect((await deliver(d))?.id).not.toBe(id);
      // Past it, the row ends without another send; its sealed values go with it.
      await endLease(id);
      expect(await deliver(d)).toEqual({
        id,
        templateCode: 'N97',
        channel: 'sms',
        outcome: { kind: 'failed', error: SEND_OUTCOME_UNKNOWN },
      });
      expect(termii.calls).toHaveLength(1);
      expect(await state(id)).toMatchObject({ status: 'failed', attempts: 1, provider: 'termii' });
    });

    /** Runs the claim, then `change` (another writer), then the result transaction. */
    const changedBetween = (change: () => Promise<unknown>): RunTx => {
      let turns = 0;
      return async (fn) => {
        turns += 1;
        if (turns === 2) await change();
        return withWorkerTx(worker, fn);
      };
    };

    test('a late result is written only to the attempt that sent it, never over a newer state', async () => {
      // Between the send and its result another writer moved the row on: a newer attempt, a
      // recorded message id, or an end. The late result changes none of them.
      const changes = [
        (id: string) => owner`UPDATE notifications SET attempts = attempts + 1 WHERE id = ${id}`,
        (id: string) =>
          owner`UPDATE notifications SET provider_msg_id = 'earlier' WHERE id = ${id}`,
        (id: string) =>
          owner`UPDATE notifications SET status = 'suppressed', error = 'ended' WHERE id = ${id}`,
      ];
      for (const change of changes) {
        const id = await smsRow('+2348000000011');
        const termii = counting('termii');
        const d = deps({ smsSenders: { termii: termii.sender } }).deps;
        await deliverOne(
          changedBetween(() => change(id)),
          { ...d, onlyNotificationIds: [id] },
        );
        expect(termii.calls).toHaveLength(1);
        const after = await state(id);
        expect(after.status).not.toBe('sent');
        expect(after.sent).toBe(false);
        expect(after.provider_msg_id).not.toBe('termii-1');
      }
    });

    test('every SMS send carries a timeout signal', async () => {
      await smsRow('+2348000000012');
      const signals: (AbortSignal | undefined)[] = [];
      const sender: SmsSender = {
        provider: 'termii',
        send: (_message, options) => {
          signals.push(options?.signal);
          return Promise.resolve({ provider: 'termii', providerMessageId: 'termii-signal' });
        },
      };
      const d = deps({ smsSenders: { termii: sender } }).deps;
      expect((await deliver(d))?.outcome).toEqual({ kind: 'sent' });
      expect(signals).toHaveLength(1);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[0]?.aborted).toBe(false);
    });

    test('an accepted send whose result write fails stays marked; it is never recorded as a failed send', async () => {
      const id = await smsRow('+2348000000008');
      const termii = counting('termii');
      let turns = 0;
      // The result transaction fails once; the database answers again after that.
      const flaky: RunTx = (fn) => {
        turns += 1;
        return turns === 2
          ? Promise.reject(new Error('connection lost'))
          : withWorkerTx(worker, fn);
      };
      const d = deps({ smsSenders: { termii: termii.sender } }).deps;
      await expect(deliverOne(flaky, { ...d, onlyNotificationIds: [id] })).rejects.toThrow(
        'connection lost',
      );
      expect(turns).toBe(2);
      expect(await state(id)).toMatchObject({ status: 'queued', provider: 'termii', error: null });
      expect(termii.calls).toHaveLength(1);
    });

    test('a failover between the runs does not send the row through the other vendor', async () => {
      const id = await smsRow('+2348000000004');
      const termii = counting('termii');
      const twilio = counting('twilio');
      const senders = { termii: termii.sender, twilio: twilio.sender };
      const first = deps({ smsSenders: senders }).deps;
      await expect(
        deliverOne(dyingAfterSend(), { ...first, onlyNotificationIds: [id] }),
      ).rejects.toThrow('worker killed');
      await endLease(id);
      const failedOver = deps({
        smsSenders: senders,
        smsVendor: () => Promise.resolve('twilio'),
      }).deps;
      expect((await deliver(failedOver))?.outcome).toEqual({
        kind: 'failed',
        error: SEND_OUTCOME_UNKNOWN,
      });
      expect([termii.calls.length, twilio.calls.length]).toEqual([1, 0]);
    });

    test('Twilio over mocked HTTP: a timeout after acceptance, or a 2xx with no sid, is one send, failed', async () => {
      const twilioWith = (fetcher: typeof fetch) =>
        createTwilioSmsSender({
          accountSid: `AC${'0'.repeat(32)}`,
          authToken: 'synthetic',
          sender: { messagingServiceSid: `MG${'1'.repeat(32)}` },
          baseUrl: 'http://twilio.test',
          timeoutMs: 50,
          fetch: fetcher,
        });
      let calls = 0;
      const hanging = ((_url: string, init?: RequestInit) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }) as typeof fetch;
      const noSid = (() => {
        calls += 1;
        return Promise.resolve(new Response('{}', { status: 201 }));
      }) as unknown as typeof fetch;
      for (const fetcher of [hanging, noSid]) {
        const id = await smsRow('+2348000000005');
        const d = deps({
          smsSenders: { twilio: twilioWith(fetcher) },
          smsVendor: () => Promise.resolve('twilio'),
        }).deps;
        const outcome = (await deliver(d))?.outcome;
        expect(outcome).toMatchObject({ kind: 'failed' });
        expect(JSON.stringify(outcome)).toContain('unavailable');
        expect(await state(id)).toMatchObject({
          status: 'failed',
          attempts: 1,
          provider: 'twilio',
        });
        // Failed is an end: a later run does not take the row again.
        expect((await deliver(d))?.id).not.toBe(id);
      }
      expect(calls).toBe(2);
    });

    test('no active vendor, or one this worker has no sender for: the row waits, unmarked', async () => {
      const id = await smsRow('+2348000000006');
      const termii = counting('termii');
      for (const vendor of [null, 'twilio']) {
        const d = deps({
          smsSenders: { termii: termii.sender },
          smsVendor: () => Promise.resolve(vendor),
        }).deps;
        expect((await deliver(d))?.outcome).toEqual({
          kind: 'waiting',
          reason: 'sender_not_configured',
        });
      }
      expect(termii.calls).toEqual([]);
      expect(await state(id)).toMatchObject({ status: 'queued', attempts: 0, provider: null });
    });

    test('the job asks otpSmsVendor: the seeded primary sends while its probes pass', async () => {
      const id = await smsRow('+2348000000007');
      const termii = counting('termii');
      const recording = createRecordingSenders();
      let clock = 0;
      const job = createNotificationsDeliver({
        only: onlyOurs,
        settings: () => ({
          onlyNotificationIds: [...made],
          sender: recording.email,
          smsSenders: { termii: termii.sender },
          cipher,
          consoleOrigin: CONSOLE,
          siteUrl: SITE,
        }),
        runMs: 2_000,
        pollMs: 1,
        now: () => (clock += 10),
      });
      await job.handle({}, { database: worker, logger: recordingLogger() });
      expect(termii.calls).toContain('+2348000000007');
      expect(await state(id)).toMatchObject({ status: 'sent', provider: 'termii' });
    });
  });
});
