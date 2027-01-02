import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import {
  createRecordingSenders,
  SenderError,
  type SmsMessage,
  type SmsSender,
} from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { createNotificationsDeliver } from '../jobs/notifications-deliver';
import { databaseTestsReady, locked, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  backoffMs,
  trustedRetryOf,
  deliverTrustedContacts,
  deliverTrustedOne,
  TRUSTED_LEASE_MS,
  TRUSTED_SEND_ATTEMPTS,
  type TrustedDeps,
  type TrustedKind,
} from './trusted-contacts';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';

// MOD-13-WRK-03 (P-0582; rules 14–16, 28; TRX-367) as app_worker: the claim mints a fresh share
// token and keeps only its hash; the send runs after the claim commits; failures retry with
// backoff and end `failed` after TRUSTED_SEND_ATTEMPTS (a missed check-in then tells the desk);
// an expired lease is taken again with a new token; and the waits: no template (GAP-MOD13-05), no
// WhatsApp sender, no SMS vendor. Runs are limited to this file's messages (the database is shared).

const run = crypto.randomUUID().slice(0, 8);
const SITE = 'https://site.example.test';
const CODES: Record<TrustedKind, string> = {
  opt_in_request: 'T_OPT',
  date_shared: 'T_SHARE',
  missed_checkin: 'T_MISSED',
  stop_confirmation: 'T_STOP',
};

describe.skipIf(!databaseTestsReady)('the trusted-contact sender', () => {
  let db: Database;
  let n = 0;
  let venue = '';
  let admin = '';
  let role = '';
  let otherRole = '';
  /** Admins who must get no desk notice: no permission, a revoked role, not active. */
  const bystanders: Record<'noPermission' | 'revoked' | 'inactive', string> = {
    noPermission: '',
    revoked: '',
    inactive: '',
  };
  const tx = <T>(fn: Parameters<typeof withWorkerTx<T>>[1]) => withWorkerTx(db, fn);
  /**
   * This file's own admins: the desk member and the bystanders. A desk notice is counted among
   * them only, because other suites sharing the database (CI's single `pnpm test` run) leave
   * active admins holding safety.escalations, and those are told too (P-0710).
   */
  const ownAdmins = () => sql`${`{${[admin, ...Object.values(bystanders)].join(',')}}`}::uuid[]`;

  beforeAll(async () => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
    const [v] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Send ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)') RETURNING id::text AS id`);
    venue = v!.id;
    // A desk member who holds safety.escalations, for the unreached-contact notice.
    const key = `tc${run.replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!)}`;
    const [r] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_roles (key, name, description) VALUES (${key}, ${key}, 'Synthetic desk role')
      RETURNING id::text AS id`);
    role = r!.id;
    await db.db.execute(sql`
      INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role}::uuid, 'safety.escalations')`);
    const [a] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`tcw-${run}@example.com`}, 'Synthetic Desk', 'Desk', 'active', 'not-a-real-hash')
      RETURNING id::text AS id`);
    admin = a!.id;
    await db.db.execute(
      sql`INSERT INTO admin_user_roles (admin_id, role_id) VALUES (${admin}::uuid, ${role}::uuid)`,
    );
    const [o] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO admin_roles (key, name, description) VALUES (${`${key}x`}, ${`${key}x`}, 'Synthetic other role')
      RETURNING id::text AS id`);
    otherRole = o!.id;
    await db.db.execute(sql`
      INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${otherRole}::uuid, 'jobs.read')`);
    const bystander = async (label: string, status: string, roleId: string, revoked: boolean) => {
      const [b] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
        VALUES (${`tcw-${label}-${run}@example.com`}, 'Synthetic Bystander', 'Bystander',
                ${status}::admin_status_t, 'not-a-real-hash')
        RETURNING id::text AS id`);
      await db.db.execute(sql`
        INSERT INTO admin_user_roles (admin_id, role_id, granted_at, revoked_at)
        VALUES (${b!.id}::uuid, ${roleId}::uuid, now() - interval '1 day',
                ${revoked ? sql`now() - interval '1 hour'` : sql`NULL`})`);
      return b!.id;
    };
    bystanders.noPermission = await bystander('np', 'active', otherRole, false);
    bystanders.revoked = await bystander('rv', 'active', role, true);
    bystanders.inactive = await bystander('ia', 'suspended', role, false);
  });
  afterAll(async () => {
    await locked(async () => {
      const admins = [admin, ...Object.values(bystanders)].filter(Boolean);
      const ids = sql`${`{${admins.join(',')}}`}::uuid[]`;
      await db.db.execute(sql`DELETE FROM admin_notifications WHERE admin_id = ANY(${ids})`);
      await db.db.execute(sql`DELETE FROM admin_user_roles WHERE admin_id = ANY(${ids})`);
      await db.db.execute(sql`DELETE FROM admin_users WHERE id = ANY(${ids})`);
      await db.db.execute(
        sql`DELETE FROM admin_roles WHERE id IN (${role}::uuid, ${otherRole}::uuid)`,
      );
      await db.db.execute(sql`DELETE FROM meetups WHERE venue_id = ${venue}::uuid`);
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`tcw.${run}.%`}`);
      await db.db.execute(sql`DELETE FROM venues WHERE id = ${venue}::uuid`);
    });
    await db.close();
  });

  const user = async (name: string) => {
    n += 1;
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`tcw.${run}.${n}@example.test`}, ${name}, 'active', 10) RETURNING id::text AS id`);
    return row!.id;
  };
  const contact = async (member: string, phone: string, channel = 'sms', status = 'active') => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at,
                                    opted_out_at, removed_at)
      VALUES (${member}::uuid, 'Contact', ${phone}, ${channel}::otp_channel_t,
              ${status}::trusted_status_t, now(), ${status === 'waiting_opt_in' ? sql`NULL` : sql`now()`},
              ${status === 'opted_out' ? sql`now()` : sql`NULL`},
              ${status === 'removed' ? sql`now()` : sql`NULL`})
      RETURNING id::text AS id`);
    return row!.id;
  };
  /** A date of `member` with someone else, accepted, without the automatic shares (flag off). */
  const meetup = async (member: string) => {
    const other = await user('Bola');
    const [low, high] = [member, other].sort();
    const [chat] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}::uuid, ${high}::uuid, 'open') RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${chat!.id}::uuid, ${member}::uuid), (${chat!.id}::uuid, ${other}::uuid)`);
    const [m] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status,
                           share_with_trusted)
      VALUES ('date', 'Coffee', ${other}::uuid, ${chat!.id}::uuid, ${venue}::uuid,
              now() + interval '1 day', now() + interval '1 day 2 hours', 'accepted', false)
      RETURNING id::text AS id`);
    return m!.id;
  };
  const message = async (
    contactId: string,
    kind: TrustedKind,
    meetupId: string | null,
    channel = 'sms',
  ) => {
    const [row] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contact_messages (trusted_contact_id, meetup_id, direction, kind, channel)
      VALUES (${contactId}::uuid, ${meetupId}::uuid, 'outbound', ${kind}, ${channel}::notif_channel_t)
      RETURNING id::text AS id`);
    return row!.id;
  };
  const state = async (id: string) => {
    const [row] = await db.db.execute<{
      status: string;
      attempts: number;
      next: Date | null;
      lease: Date | null;
      error: string | null;
      provider_msg_id: string | null;
    }>(sql`
      SELECT status::text AS status, attempts, next_attempt_at AS next, lease_until AS lease,
             last_error AS error, provider_msg_id FROM trusted_contact_messages WHERE id = ${id}::uuid`);
    // Raw rows carry timestamps as text.
    return {
      ...row!,
      attempts: Number(row!.attempts),
      next: row!.next === null ? null : new Date(row!.next),
      lease: row!.lease === null ? null : new Date(row!.lease),
    };
  };
  const shareHash = async (meetupId: string, contactId: string) => {
    const [row] = await db.db.execute<{ hash: string; user_id: string }>(sql`
      SELECT encode(token_hash, 'hex') AS hash, user_id::text AS user_id FROM meetup_shares
       WHERE meetup_id = ${meetupId}::uuid AND trusted_contact_id = ${contactId}::uuid`);
    return row;
  };
  /** A recording SMS sender; `fail` makes every send throw. */
  const sms = (fail = false) => {
    const sent: SmsMessage[] = [];
    const sender: SmsSender = {
      provider: 'console',
      send: (m) => {
        if (fail) {
          const error = new Error('vendor refused');
          error.name = 'SenderError';
          return Promise.reject(error);
        }
        sent.push(m);
        return Promise.resolve({ provider: 'console', providerMessageId: `pm-${sent.length}` });
      },
    };
    return { sender, sent };
  };
  const deps = (sender: SmsSender, over: Partial<TrustedDeps> = {}): TrustedDeps => ({
    // A message's `created_at` is the database's clock to the microsecond; the sender's `at` is
    // `new Date()`, to the millisecond. Read in the same millisecond as the insert, `at` sorts
    // before `created_at` and the message is not yet due (the CI flake of 16 Dec 2026). One
    // millisecond ahead, every message these tests insert is due.
    now: () => new Date(Date.now() + 1),
    smsVendor: () => Promise.resolve('console'),
    smsSenders: { console: sender },
    templates: CODES,
    render: (_tx, input) =>
      Promise.resolve({
        body: `[${input.code}] ${input.params.memberName ?? ''} ${input.params.link ?? ''}`.trim(),
      }),
    linkBase: SITE,
    ...over,
  });

  test('a share message: a fresh token for this send, only its hash kept, the link in the text; sent once', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000501');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    const { sender, sent } = sms();
    const step = await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    expect(step).toMatchObject({
      id,
      messageKind: 'missed_checkin',
      last4: '0501',
      outcome: { kind: 'sent' },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe('+2348030000501');
    const token = sent[0]!.body.split(`${SITE}/s/`)[1]!;
    const share = await shareHash(m, c);
    // The share was made for this contact (none existed: the flag was off); the member is its owner.
    expect(share!.user_id).toBe(member);
    expect(share!.hash).toBe(
      createHash('sha256').update(Buffer.from(token, 'base64url')).digest('hex'),
    );
    expect(await state(id)).toMatchObject({
      status: 'sent',
      attempts: 1,
      lease: null,
      provider_msg_id: 'pm-1',
    });
    expect(await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), [])).toBeNull();
  });

  test('a failed send is tried again after a backoff, and is failed after the last try; a missed check-in then tells the desk', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000502');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    const { sender } = sms(true);
    const first = await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    expect(first!.outcome).toEqual({ kind: 'retry', error: 'SenderError' });
    const afterOne = await state(id);
    expect([afterOne.status, afterOne.attempts, afterOne.lease, afterOne.error]).toEqual([
      'queued',
      1,
      null,
      'SenderError',
    ]);
    expect(afterOne.next!.getTime() - Date.now()).toBeGreaterThan(backoffMs(1) - 5_000);
    // Not due again before the backoff.
    expect(await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), [])).toBeNull();
    for (let k = 2; k <= TRUSTED_SEND_ATTEMPTS; k += 1) {
      await db.db
        .execute(sql`UPDATE trusted_contact_messages SET next_attempt_at = now() - interval '1 second'
                               WHERE id = ${id}::uuid`);
      await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    }
    const final = await state(id);
    expect([final.status, final.attempts, final.error]).toEqual([
      'failed',
      TRUSTED_SEND_ATTEMPTS,
      'SenderError',
    ]);
    const notices = await db.db.execute<{ priority: number; title: string }>(sql`
      SELECT priority, title FROM admin_notifications
       WHERE admin_id = ${admin}::uuid AND dedupe_key = ${`safety.contact_unreached:${id}`}`);
    // Only the last four digits reach the desk's notice (rule 28).
    expect(notices.map((r) => ({ ...r }))).toEqual([
      { priority: 1, title: 'Trusted contact not reached (…0502)' },
    ]);
    // Of this file's admins, only the active one holding safety.escalations through a live role
    // is told.
    const told = await db.db.execute<{ admin_id: string }>(sql`
      SELECT admin_id::text AS admin_id FROM admin_notifications
       WHERE dedupe_key = ${`safety.contact_unreached:${id}`} AND admin_id = ANY(${ownAdmins()})`);
    expect(told.map((r) => r.admin_id)).toEqual([admin]);
    expect(backoffMs(1)).toBe(60_000);
    expect(backoffMs(4)).toBe(8 * 60_000);
    expect(backoffMs(20)).toBe(60 * 60_000);
  });

  test('the tries and waits are the trusted_contacts.* keys the run read (P-1008)', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000503');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    const { sender } = sms(true);
    const retry = { maxAttempts: 2, backoffBaseMs: 10_000, backoffMaxMs: 15_000 };
    await deliverTrustedOne(tx, deps(sender, { onlyIds: [id], retry }), []);
    const afterOne = await state(id);
    expect(afterOne.attempts).toBe(1);
    const wait = afterOne.next!.getTime() - Date.now();
    expect(wait).toBeGreaterThan(5_000);
    expect(wait).toBeLessThanOrEqual(10_000);
    await db.db
      .execute(sql`UPDATE trusted_contact_messages SET next_attempt_at = now() - interval '1 second'
                             WHERE id = ${id}::uuid`);
    await deliverTrustedOne(tx, deps(sender, { onlyIds: [id], retry }), []);
    const final = await state(id);
    expect([final.status, final.attempts]).toEqual(['failed', 2]);
    expect([backoffMs(1, retry), backoffMs(2, retry), backoffMs(5, retry)]).toEqual([
      10_000, 15_000, 15_000,
    ]);
  });

  test('the job reads trusted_contacts.send_max_attempts and the waits: a key below the default gives up sooner (P-1008)', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000504');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    const { sender } = sms(true);
    await withRemoteConfigForTest(
      {
        'trusted_contacts.send_max_attempts': 2,
        'trusted_contacts.retry_backoff_base_seconds': 30,
        'trusted_contacts.retry_backoff_max_seconds': 90,
      },
      async () => {
        const retry = await trustedRetryOf(db);
        expect(retry).toEqual({ maxAttempts: 2, backoffBaseMs: 30_000, backoffMaxMs: 90_000 });
        await deliverTrustedOne(tx, deps(sender, { onlyIds: [id], retry }), []);
        expect((await state(id)).status).toBe('queued');
        await db.db
          .execute(sql`UPDATE trusted_contact_messages SET next_attempt_at = now() - interval '1 second'
                                 WHERE id = ${id}::uuid`);
        await deliverTrustedOne(tx, deps(sender, { onlyIds: [id], retry }), []);
        // Two tries, the key's value, not the coded five.
        const final = await state(id);
        expect([final.status, final.attempts]).toEqual(['failed', 2]);
      },
      migrationUrl,
    );
  });

  test('the notifications.deliver job gives up after trusted_contacts.send_max_attempts tries, read when each run starts (P-1008)', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000505');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    const { sender } = sms(true);
    let clock = 0;
    const job = createNotificationsDeliver({
      // This message alone, and no other suite's notification, broadcast or Resend event (P-1461):
      // older due messages of another suite would use up the run first.
      only: {
        broadcastIds: [],
        resendEventIds: [],
        trustedMessageIds: [id],
        twilioStatusEventIds: [],
      },
      settings: () => ({
        onlyNotificationIds: [],
        sender: createRecordingSenders().email,
        smsSenders: { console: sender },
        smsVendor: () => Promise.resolve('console'),
        cipher: null,
        inbox: null,
        siteUrl: SITE,
        clock: () => new Date(Date.now() + 1),
      }),
      trusted: { templates: CODES, render: deps(sender).render },
      runMs: 50,
      pollMs: 1,
      now: () => (clock += 10),
    });
    const run = () => job.handle({}, { database: db, logger: recordingLogger() });
    await withRemoteConfigForTest(
      {
        'trusted_contacts.send_max_attempts': 2,
        'trusted_contacts.retry_backoff_base_seconds': 30,
        'trusted_contacts.retry_backoff_max_seconds': 90,
      },
      async () => {
        await run();
        const afterOne = await state(id);
        expect([afterOne.status, afterOne.attempts]).toEqual(['queued', 1]);
        // The key's 30-second wait, not the coded minute.
        const wait = afterOne.next!.getTime() - Date.now();
        expect(wait).toBeGreaterThan(20_000);
        expect(wait).toBeLessThanOrEqual(30_000);
        await db.db
          .execute(sql`UPDATE trusted_contact_messages SET next_attempt_at = now() - interval '1 second'
                                 WHERE id = ${id}::uuid`);
        await run();
        // Two tries, the key's value, not the coded five.
        const final = await state(id);
        expect([final.status, final.attempts]).toEqual(['failed', 2]);
      },
      migrationUrl,
    );
  });

  test('an expired lease is taken again with a new token: the earlier hash is gone', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000503');
    const m = await meetup(member);
    const id = await message(c, 'date_shared', m);
    // A crashed run: claimed (a hash written, the lease set) but never sent.
    await db.db.execute(sql`
      INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
      VALUES (${m}::uuid, ${member}::uuid, ${c}::uuid, decode(repeat('ab', 32), 'hex'), now() + interval '2 days')`);
    await db.db.execute(sql`UPDATE trusted_contact_messages SET attempts = 1, provider = 'console',
                             lease_until = now() - interval '1 second' WHERE id = ${id}::uuid`);
    const { sender, sent } = sms();
    const step = await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    expect(step!.outcome).toEqual({ kind: 'sent' });
    expect((await shareHash(m, c))!.hash).not.toBe('ab'.repeat(32));
    expect(sent).toHaveLength(1);
    expect((await state(id)).attempts).toBe(2);
  });

  test('rule 14: an opt-in goes only to a contact still waiting for YES; any other text only to an active one; else suppressed', async () => {
    const member = await user('Ada');
    const waiting = await contact(member, '+2348030000504', 'sms', 'waiting_opt_in');
    const active = await contact(member, '+2348030000505');
    const m = await meetup(member);
    const optIn = await message(waiting, 'opt_in_request', null);
    const lateOptIn = await message(active, 'opt_in_request', null);
    const notYet = await message(waiting, 'date_shared', m);
    const { sender, sent } = sms();
    const counts = await deliverTrustedContacts(
      tx,
      deps(sender, { onlyIds: [optIn, lateOptIn, notYet] }),
      () => false,
    );
    expect(counts).toEqual({ sent: 1, suppressed: 2 });
    expect([
      (await state(optIn)).status,
      (await state(lateOptIn)).status,
      (await state(notYet)).status,
    ]).toEqual(['sent', 'suppressed', 'suppressed']);
    expect(sent.map((s) => s.to)).toContain('+2348030000504');
    expect(sent.map((s) => s.to)).not.toContain('+2348030000505');
  });

  test('the waits: no template (GAP-MOD13-05), a WhatsApp contact (no sender, never SMS instead), no SMS vendor, no link base; the row stays queued', async () => {
    const member = await user('Ada');
    const sms1 = await contact(member, '+2348030000506');
    const wa = await contact(member, '+2348030000507', 'whatsapp');
    const m = await meetup(member);
    const a = await message(sms1, 'missed_checkin', m);
    const b = await message(wa, 'missed_checkin', m, 'whatsapp');
    const { sender, sent } = sms();
    const none = {
      opt_in_request: null,
      date_shared: null,
      missed_checkin: null,
      stop_confirmation: null,
    };
    const results = [
      await deliverTrustedOne(tx, deps(sender, { templates: none, onlyIds: [a] }), []),
      await deliverTrustedOne(tx, deps(sender, { onlyIds: [b] }), []),
      await deliverTrustedOne(
        tx,
        deps(sender, { smsVendor: () => Promise.resolve(null), onlyIds: [a] }),
        [],
      ),
      await deliverTrustedOne(tx, deps(sender, { linkBase: null, onlyIds: [a] }), []),
    ];
    expect(results.map((r) => r!.outcome)).toEqual([
      { kind: 'waiting', reason: 'template_unseeded' },
      { kind: 'waiting', reason: 'no_whatsapp_sender' },
      { kind: 'waiting', reason: 'sender_not_configured' },
      { kind: 'waiting', reason: 'no_link_base' },
    ]);
    expect(sent).toEqual([]);
    expect([(await state(a)).status, (await state(a)).attempts, (await state(b)).status]).toEqual([
      'queued',
      0,
      'queued',
    ]);
  });
  /** Fails `id` for good in one send: its attempts already one short of the last. */
  const failForGood = async (id: string) => {
    await db.db
      .execute(sql`UPDATE trusted_contact_messages SET attempts = ${TRUSTED_SEND_ATTEMPTS - 1}
                             WHERE id = ${id}::uuid`);
    const { sender } = sms(true);
    return deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
  };

  test('only a missed check-in that fails for good tells the desk: a failed date share does not', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000508');
    const m = await meetup(member);
    const id = await message(c, 'date_shared', m);
    expect((await failForGood(id))!.outcome).toEqual({ kind: 'failed', error: 'SenderError' });
    const notices = await db.db.execute(sql`
      SELECT 1 FROM admin_notifications WHERE dedupe_key = ${`safety.contact_unreached:${id}`}`);
    expect(notices).toHaveLength(0);
  });

  test('reachability: a stop confirmation goes to a contact who has opted out; nothing goes to a removed contact, a stop confirmation included', async () => {
    const member = await user('Ada');
    const stopped = await contact(member, '+2348030000509', 'sms', 'opted_out');
    const removed = await contact(member, '+2348030000510', 'sms', 'removed');
    const m = await meetup(member);
    const confirm = await message(stopped, 'stop_confirmation', null);
    const removedStop = await message(removed, 'stop_confirmation', null);
    const removedShare = await message(removed, 'date_shared', m);
    const { sender, sent } = sms();
    const counts = await deliverTrustedContacts(
      tx,
      deps(sender, { onlyIds: [confirm, removedStop, removedShare] }),
      () => false,
    );
    expect(counts).toEqual({ sent: 1, suppressed: 2 });
    expect([
      (await state(confirm)).status,
      (await state(removedStop)).status,
      (await state(removedShare)).status,
    ]).toEqual(['sent', 'suppressed', 'suppressed']);
    expect(sent.map((s) => s.to)).toEqual(['+2348030000509']);
  });

  test('the lease: the claim sets it before the send; a row under a live lease is not taken again', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000511');
    const id = await message(c, 'opt_in_request', null);
    await db.db
      .execute(sql`UPDATE trusted_contacts SET status = 'waiting_opt_in', opted_in_at = NULL
                             WHERE id = ${c}::uuid`);
    let leaseAtSend: Date | null = null;
    const sender: SmsSender = {
      provider: 'console',
      send: async () => {
        leaseAtSend = (await state(id)).lease;
        return { provider: 'console', providerMessageId: 'pm-lease' };
      },
    };
    const before = Date.now();
    await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    // Set in the claim (committed before the send): about TRUSTED_LEASE_MS ahead.
    expect(leaseAtSend).not.toBeNull();
    expect(leaseAtSend!.getTime() - before).toBeGreaterThan(TRUSTED_LEASE_MS - 60_000);
    expect(leaseAtSend!.getTime() - before).toBeLessThan(TRUSTED_LEASE_MS + 60_000);

    const held = await message(c, 'opt_in_request', null);
    await db.db
      .execute(sql`UPDATE trusted_contact_messages SET lease_until = now() + interval '1 minute'
                             WHERE id = ${held}::uuid`);
    const { sender: other, sent } = sms();
    expect(await deliverTrustedOne(tx, deps(other, { onlyIds: [held] }), [])).toBeNull();
    expect(sent).toEqual([]);
  });

  test('rule 17: the share expires share_link.expiry_hours_after hours after the meet-up ends', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000512');
    const m = await meetup(member);
    const id = await message(c, 'date_shared', m);
    const { sender } = sms();
    await withRemoteConfigForTest(
      { 'share_link.expiry_hours_after': 7 },
      () => deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []),
      migrationUrl,
    );
    const [row] = await db.db.execute<{ hours: string }>(sql`
      SELECT extract(epoch FROM s.expires_at - mt.ends_at) / 3600 AS hours
        FROM meetup_shares s JOIN meetups mt ON mt.id = s.meetup_id
       WHERE s.meetup_id = ${m}::uuid AND s.trusted_contact_id = ${c}::uuid`);
    expect(Number(row!.hours)).toBe(7);
  });

  test('a waiting row is counted once and the run ends; a renderer with no text leaves the row queued with no attempt', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000513');
    const m = await meetup(member);
    const id = await message(c, 'missed_checkin', m);
    // The link the contact already holds (an earlier date share) must keep working.
    await db.db.execute(sql`
      INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
      VALUES (${m}::uuid, ${member}::uuid, ${c}::uuid, decode(repeat('cd', 32), 'hex'), now() + interval '2 days')`);
    const { sender, sent } = sms();
    let polls = 0;
    // Without the skip the loop would take the same row until stop(): it is stopped at 20.
    const counts = await deliverTrustedContacts(
      tx,
      deps(sender, { render: () => Promise.resolve(null), onlyIds: [id] }),
      () => (polls += 1) > 20,
    );
    expect(counts).toEqual({ 'waiting:template_unseeded': 1 });
    expect(polls).toBeLessThan(5);
    expect(sent).toEqual([]);
    expect(await state(id)).toMatchObject({ status: 'queued', attempts: 0, lease: null });
    expect((await shareHash(m, c))!.hash).toBe('cd'.repeat(32));
  });
  test("Twilio's 21610 (opted out at Twilio) is final at once: the number's contacts opt out, their shares revoke, their queued messages stop; a missed check-in tells the desk", async () => {
    const [a, b] = [await user('Ada'), await user('Bola')];
    const phone = '+2348030000514';
    const mine = await contact(a, phone);
    const theirs = await contact(b, phone);
    const m = await meetup(a);
    const id = await message(mine, 'missed_checkin', m);
    const other = await message(theirs, 'opt_in_request', null);
    const sender: SmsSender = {
      provider: 'twilio',
      send: () =>
        Promise.reject(new SenderError('twilio', 'rejected', { status: 400, vendorCode: 21610 })),
    };
    const step = await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    expect(step!.outcome).toEqual({ kind: 'failed', error: 'vendor_opted_out' });
    expect(await state(id)).toMatchObject({
      status: 'failed',
      attempts: 1,
      error: 'vendor_opted_out',
    });
    expect((await state(other)).status).toBe('suppressed');
    const statuses = await db.db.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM trusted_contacts WHERE phone = ${phone} ORDER BY id`);
    expect(statuses.map((r) => r.status)).toEqual(['opted_out', 'opted_out']);
    const [share] = await db.db.execute<{ revoked: boolean }>(sql`
      SELECT revoked_at IS NOT NULL AS revoked FROM meetup_shares
       WHERE meetup_id = ${m}::uuid AND trusted_contact_id = ${mine}::uuid`);
    expect(share!.revoked).toBe(true);
    const told = await db.db.execute<{ admin_id: string }>(sql`
      SELECT admin_id::text AS admin_id FROM admin_notifications
       WHERE dedupe_key = ${`safety.contact_unreached:${id}`} AND admin_id = ANY(${ownAdmins()})`);
    expect(told.map((r) => r.admin_id)).toEqual([admin]);
  });

  test('P-1367: a 21610 opt-out tells each member whose contact it opted out, once, after the commit', async () => {
    const [a, b] = [await user('Ada'), await user('Bola')];
    const phone = '+2348030000515';
    const mine = await contact(a, phone);
    const theirs = await contact(b, phone);
    const id = await message(mine, 'missed_checkin', await meetup(a));
    const frames: MemberFrame[] = [];
    const events: MemberEvents = {
      publish: (batch) => {
        frames.push(...batch);
        return Promise.resolve(0);
      },
      close: () => {},
    };
    const sender: SmsSender = {
      provider: 'twilio',
      send: () =>
        Promise.reject(new SenderError('twilio', 'rejected', { status: 400, vendorCode: 21610 })),
    };
    await deliverTrustedOne(tx, deps(sender, { onlyIds: [id], events }), []);
    expect(frames).toEqual(
      [
        { userId: a, type: 'trusted_contact.updated', data: { id: mine, status: 'opted_out' } },
        { userId: b, type: 'trusted_contact.updated', data: { id: theirs, status: 'opted_out' } },
      ].sort((x, y) => (x.data.id < y.data.id ? -1 : 1)),
    );
  });

  test('another vendor refusal still retries: only 21610 is final', async () => {
    const member = await user('Ada');
    const c = await contact(member, '+2348030000515');
    const id = await message(c, 'opt_in_request', null);
    await db.db
      .execute(sql`UPDATE trusted_contacts SET status = 'waiting_opt_in', opted_in_at = NULL
                             WHERE id = ${c}::uuid`);
    const sender: SmsSender = {
      provider: 'twilio',
      send: () =>
        Promise.reject(new SenderError('twilio', 'rejected', { status: 400, vendorCode: 21211 })),
    };
    const step = await deliverTrustedOne(tx, deps(sender, { onlyIds: [id] }), []);
    expect(step!.outcome).toEqual({ kind: 'retry', error: 'SenderError' });
    expect((await state(id)).status).toBe('queued');
    const [row] = await db.db.execute<{ status: string }>(sql`
      SELECT status::text AS status FROM trusted_contacts WHERE id = ${c}::uuid`);
    expect(row!.status).toBe('waiting_opt_in');
  });
});
