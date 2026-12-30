import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  authRecordsRetentionPart,
  meetupSharesRetentionPart,
  notificationHistoryRetentionPart,
  securityIncidentsRetentionPart,
  supportRetentionPart,
  vendorHealthChecksRetentionPart,
} from './time-purges';

// The time-based parts of retention.purge on PostgreSQL as app_worker (MOD-16-WRK-03 part B,
// P-0736; TRX-514; 1MM-DB-06 §5 rows 10, 15, 16, 19 and §7; coordinator ruling of 21 Dec 2026):
// for each table, a row past its period goes, a recent one stays, and a held member's old row stays.
// Vendor probe results (P-1289, TRX-1063; GAP-MOD02-38) name no member: the period alone decides.
// Security incidents (P-1324, TRX-1098; GAP-MOD17-14): 7 years after resolution, unless held.
// Help votes (P-1321, TRX-1095; GAP-MOD14-17): a visitor's vote names no member: the period decides.
// Fixtures are written by the owner with foreign-key triggers off (replica mode) and removed after.

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const hash = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32)));

describe.skipIf(!databaseTestsReady || !migrationUrl)('retention.purge time-based parts', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const made: { table: string; key: string; id: string }[] = [];
  const held = crypto.randomUUID();
  const free = crypto.randomUUID();

  /** Inserts one row with foreign keys off; answers its key. */
  const row = async (
    table: string,
    key: string,
    insert: (tx: postgres.TransactionSql) => Promise<string>,
  ) => {
    const id = await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      return insert(tx);
    });
    made.push({ table, key, id });
    return id;
  };
  const exists = async (table: string, key: string, id: string) =>
    (await owner.unsafe(`SELECT 1 FROM ${table} WHERE ${key}::text = $1`, [id])).length > 0;
  const run = (part: { run: (c: never) => Promise<unknown> }) =>
    part.run({ database: worker, logger: recordingLogger() } as never);

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    // A live legal hold on one member (DB-06 §7): their rows outlive every period.
    await row('legal_holds', 'id', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('user', ${held}::uuid, 'Synthetic hold for the purge', ${crypto.randomUUID()}::uuid,
                now() + interval '30 days', 'live')
        RETURNING id::text AS id`;
      return r!.id;
    });
  });

  afterAll(async () => {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      for (const { table, key, id } of made.reverse()) {
        await tx.unsafe(`DELETE FROM ${table} WHERE ${key}::text = $1`, [id]);
      }
    });
    await owner.end();
    await worker.close();
  });

  test('auth records (row 15): OTPs past 30 days, attempts and lockouts past 90, refresh tokens 7 days after expiry', async () => {
    const otp = (who: string, age: number) =>
      row('otp_challenges', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO otp_challenges (user_id, purpose, channel, destination_hash, code_hash, max_attempts,
                                      created_at, expires_at)
          VALUES (${who}::uuid, 'new_device', 'sms', ${hash()}, 'synthetic', 5,
                  ${ago(age)}::timestamptz, ${ago(age)}::timestamptz + interval '5 minutes')
          RETURNING id::text AS id`;
        return r!.id;
      });
    const attempt = (who: string, age: number) =>
      row('login_attempts', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO login_attempts (user_id, identifier_hash, method, success, created_at)
          VALUES (${who}::uuid, ${hash()}, 'password', false, ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const lockout = (who: string, age: number) =>
      row('account_lockouts', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO account_lockouts (user_id, subject_kind, subject_hash, reason, locked_at, locked_until)
          VALUES (${who}::uuid, 'account', ${hash()}, 'wrong_password', ${ago(age + 1)}::timestamptz,
                  ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const inForce = (who: string) =>
      row('account_lockouts', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO account_lockouts (user_id, subject_kind, subject_hash, reason, locked_at, locked_until)
          VALUES (${who}::uuid, 'account', ${hash()}, 'risk', ${ago(120)}::timestamptz,
                  now() + interval '30 days')
          RETURNING id::text AS id`;
        return r!.id;
      });
    const token = (who: string, expiredDaysAgo: number) =>
      row('refresh_tokens', 'id', async (tx) => {
        const session = await tx<{ id: string }[]>`
          INSERT INTO sessions (user_id, auth_method, absolute_expires_at, client_kind)
          VALUES (${who}::uuid, 'password', now() + interval '1 day', 'app') RETURNING id::text AS id`;
        made.push({ table: 'sessions', key: 'id', id: session[0]!.id });
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO refresh_tokens (session_id, token_hash, issued_at, expires_at)
          VALUES (${session[0]!.id}::uuid, ${hash()}, ${ago(expiredDaysAgo + 30)}::timestamptz,
                  ${ago(expiredDaysAgo)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });

    const cases = [
      ['otp_challenges', await otp(free, 31), false],
      ['otp_challenges', await otp(free, 10), true],
      ['otp_challenges', await otp(held, 31), true],
      ['login_attempts', await attempt(free, 91), false],
      ['login_attempts', await attempt(free, 30), true],
      ['login_attempts', await attempt(held, 91), true],
      ['account_lockouts', await lockout(free, 91), false],
      ['account_lockouts', await lockout(free, 30), true],
      ['account_lockouts', await lockout(held, 91), true],
      // Review of #722: locked 120 days ago and still in force for 30 days: purging it would unlock
      // the account, so the clock is when the lock ends, never when it began.
      ['account_lockouts', await inForce(free), true],
      ['refresh_tokens', await token(free, 8), false],
      ['refresh_tokens', await token(free, 2), true],
      ['refresh_tokens', await token(held, 8), true],
    ] as const;
    await run(authRecordsRetentionPart());
    for (const [table, id, kept] of cases) {
      expect({ table, kept: await exists(table, 'id', id) }).toEqual({ table, kept });
    }
  });

  test('notifications (row 16): notifications past 90 days, inbox items past 180', async () => {
    const notification = (who: string, age: number) =>
      row('notifications', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO notifications (user_id, template_code, channel, locale, recipient_kind, created_at)
          VALUES (${who}::uuid, 'N20', 'in_app', 'en', 'member', ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const inbox = (who: string, age: number) =>
      row('inbox_items', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO inbox_items (user_id, template_code, deep_link, created_at)
          VALUES (${who}::uuid, 'N20', '/likes', ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const cases = [
      ['notifications', await notification(free, 91), false],
      ['notifications', await notification(free, 30), true],
      ['notifications', await notification(held, 91), true],
      ['inbox_items', await inbox(free, 181), false],
      ['inbox_items', await inbox(free, 100), true],
      ['inbox_items', await inbox(held, 181), true],
    ] as const;
    await run(notificationHistoryRetentionPart());
    for (const [table, id, kept] of cases) {
      expect({ table, kept: await exists(table, 'id', id) }).toEqual({ table, kept });
    }
  });

  test('support (row 19): a ticket closed 24 months ago goes with its messages; open ones and held members stay; old feedback goes', async () => {
    const ticket = (who: string, status: string, solvedDaysAgo: number) =>
      row('support_tickets', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO support_tickets (user_id, channel, status, solved_at, created_at, updated_at)
          VALUES (${who}::uuid, 'in_app_chat', ${status}::ticket_status_t, ${ago(solvedDaysAgo)}::timestamptz,
                  ${ago(solvedDaysAgo + 1)}::timestamptz, ${ago(solvedDaysAgo)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const old = 24 * 31 + 5;
    const closed = await ticket(free, 'closed', old);
    const message = await row('support_messages', 'id', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO support_messages (ticket_id, author_kind, author_user_id, body)
        VALUES (${closed}::uuid, 'member', ${free}::uuid, 'Synthetic message') RETURNING id::text AS id`;
      return r!.id;
    });
    const feedback = (who: string, age: number) =>
      row('feedback', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO feedback (user_id, rating, created_at) VALUES (${who}::uuid, 4, ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const cases = [
      ['support_tickets', closed, false],
      ['support_messages', message, false],
      ['support_tickets', await ticket(free, 'solved', 100), true],
      ['support_tickets', await ticket(free, 'open', old), true],
      ['support_tickets', await ticket(held, 'closed', old), true],
      ['feedback', await feedback(free, old), false],
      ['feedback', await feedback(free, 100), true],
      ['feedback', await feedback(held, old), true],
    ] as const;
    await run(supportRetentionPart());
    for (const [table, id, kept] of cases) {
      expect({ table, kept: await exists(table, 'id', id) }).toEqual({ table, kept });
    }
  });

  test('help votes (GAP-MOD14-17): votes over 24 months old go, a member’s and a visitor’s; newer ones and a held member’s stay', async () => {
    // Each vote on its own article (foreign keys off), so the one-vote indexes never meet.
    const vote = (who: string | null, age: number) =>
      row('help_article_votes', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO help_article_votes (article_id, user_id, anon_device_hash, helpful, created_at)
          VALUES (${crypto.randomUUID()}::uuid, ${who}::uuid, ${who ? null : hash()}, true,
                  ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const old = 24 * 31 + 5;
    const recent = 24 * 30 - 10;
    const cases = [
      ['member, old', await vote(free, old), false],
      ['visitor, old', await vote(null, old), false],
      ['member, recent', await vote(free, recent), true],
      ['visitor, recent', await vote(null, recent), true],
      ['held member, old', await vote(held, old), true],
    ] as const;
    const counts = (await run(supportRetentionPart())) as Record<string, number>;
    expect(counts.help_votes).toBeGreaterThanOrEqual(2);
    for (const [which, id, kept] of cases) {
      expect({ which, kept: await exists('help_article_votes', 'id', id) }).toEqual({
        which,
        kept,
      });
    }
  });

  test('meet-up shares (row 10): a link expired 30 days ago goes; a recent one and a held member’s stay', async () => {
    const share = (who: string, expiredDaysAgo: number) =>
      row('meetup_shares', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
          VALUES (${crypto.randomUUID()}::uuid, ${who}::uuid, ${crypto.randomUUID()}::uuid, ${hash()},
                  ${ago(expiredDaysAgo)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const cases = [
      ['meetup_shares', await share(free, 31), false],
      ['meetup_shares', await share(free, 5), true],
      ['meetup_shares', await share(held, 31), true],
    ] as const;
    await run(meetupSharesRetentionPart());
    for (const [table, id, kept] of cases) {
      expect({ table, kept: await exists(table, 'id', id) }).toEqual({ table, kept });
    }
  });

  test('vendor probe results (GAP-MOD02-38): rows probed over 30 days ago go, newer ones stay, never more than the batch per statement', async () => {
    const probe = (age: number) =>
      row('vendor_health_checks', 'id', async (tx) => {
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO vendor_health_checks (vendor, ok, latency_ms, detail, checked_at)
          VALUES ('resend', true, 12, 'Synthetic probe', ${ago(age)}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const old = [
      await probe(31),
      await probe(31),
      await probe(32),
      await probe(45),
      await probe(400),
    ];
    const recent = [await probe(29), await probe(1), await probe(0)];
    const remaining = async (ids: string[]) => {
      let n = 0;
      for (const id of ids) if (await exists('vendor_health_checks', 'id', id)) n += 1;
      return n;
    };

    // One statement only (the signal reads as aborted from its second check on): with batches of
    // 2 and at least five rows due, exactly 2 go and the rest wait for the next statement.
    let checks = 0;
    const afterOne = {
      get aborted() {
        checks += 1;
        return checks > 1;
      },
    } as unknown as AbortSignal;
    const first = await vendorHealthChecksRetentionPart({ batchSize: 2 }).run({
      database: worker,
      logger: recordingLogger(),
      signal: afterOne,
    } as never);
    expect(first).toEqual({ checks: 2 });
    expect(await remaining(recent)).toBe(3);
    expect(await remaining(old)).toBeGreaterThanOrEqual(3);

    // The registered part (batches of 2,000) takes the rest and keeps every row under 30 days.
    const rest = await run(vendorHealthChecksRetentionPart());
    expect((rest as { checks: number }).checks).toBeGreaterThanOrEqual(3);
    for (const id of old) {
      expect({ id, kept: await exists('vendor_health_checks', 'id', id) }).toEqual({
        id,
        kept: false,
      });
    }
    for (const id of recent) {
      expect({ id, kept: await exists('vendor_health_checks', 'id', id) }).toEqual({
        id,
        kept: true,
      });
    }
  });
  test('security incidents (GAP-MOD17-14): resolved or post-mortem over 7 years ago go, a held one, a newer one and an unresolved one stay; a linked detection loses only the link', async () => {
    const YEAR = 365.25;
    const incident = (status: string, resolvedYearsAgo: number | null, awareYearsAgo = 9) =>
      row('security_incidents', 'id', async (tx) => {
        const resolved = resolvedYearsAgo === null ? null : ago(resolvedYearsAgo * YEAR);
        const [r] = await tx<{ id: string }[]>`
          INSERT INTO security_incidents (title, severity, category, status, aware_at, contained_at,
                                          resolved_at)
          VALUES ('Synthetic incident for the purge', 3, 'other', ${status},
                  ${ago(awareYearsAgo * YEAR)}::timestamptz,
                  ${status === 'open' ? null : ago(awareYearsAgo * YEAR - 1)}::timestamptz,
                  ${resolved}::timestamptz)
          RETURNING id::text AS id`;
        return r!.id;
      });
    const resolvedOld = await incident('resolved', 7 + 2 / YEAR);
    const postMortemOld = await incident('post_mortem', 8);
    const heldOld = await incident('resolved', 8);
    const resolvedRecent = await incident('resolved', 6);
    const openOld = await incident('open', null);
    const containedOld = await incident('contained', null);
    // A hold naming the incident (scope kind `security_incident`, migration 0356) keeps it.
    await row('legal_holds', 'id', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, review_at, status)
        VALUES ('security_incident', ${heldOld}::uuid, 'Synthetic hold on an incident',
                ${crypto.randomUUID()}::uuid, now() + interval '30 days', 'live')
        RETURNING id::text AS id`;
      return r!.id;
    });
    // A detection linked to a purged incident (ON DELETE SET NULL): it stays, unlinked.
    const detection = await row('security_detections', 'id', async (tx) => {
      const [r] = await tx<{ id: string }[]>`
        INSERT INTO security_detections (rule_key, subject_kind, subject_value, window_start,
                                         window_end, incident_id)
        VALUES ('synthetic_rule', 'ip_prefix', '192.0.2.0/24', now() - interval '1 hour', now(),
                ${resolvedOld}::uuid)
        RETURNING id::text AS id`;
      return r!.id;
    });

    const counts = await run(securityIncidentsRetentionPart());
    expect((counts as { incidents: number }).incidents).toBeGreaterThanOrEqual(2);
    for (const id of [resolvedOld, postMortemOld]) {
      expect({ id, kept: await exists('security_incidents', 'id', id) }).toEqual({
        id,
        kept: false,
      });
    }
    for (const id of [heldOld, resolvedRecent, openOld, containedOld]) {
      expect({ id, kept: await exists('security_incidents', 'id', id) }).toEqual({
        id,
        kept: true,
      });
    }
    const [linked] = await owner<{ incident_id: string | null }[]>`
      SELECT incident_id::text FROM security_detections WHERE id = ${detection}::uuid`;
    expect(linked).toEqual({ incident_id: null });
  });
});
