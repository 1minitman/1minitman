import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0180_trusted_contact_replies.sql (MOD-13-API-07, P-0586; TRX-371; rules 14, 15,
// 28) with roles.sql: take_trusted_reply() takes the oldest received Twilio `sms.inbound` event and
// applies the reply. YES opts in where the opt-in was sent; STOP opts out every live contact with
// the number, whichever member's, revokes their shares and suppresses their queued messages, with
// no confirmation of ours (Twilio's Advanced Opt-Out replies, GAP-MOD13-21); anything else is noted. Each case runs in an owner transaction that is
// rolled back; the call is the worker's role inside a savepoint. Received Twilio replies stored by
// other files are set aside inside the transaction, so the oldest due event is this test's.

const urls = { migration: process.env.DATABASE_MIGRATION_URL, member: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const run = crypto.randomUUID().slice(0, 8);
let n = 0;

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      await tx`UPDATE webhook_events SET status = 'ignored'
                WHERE provider = 'twilio' AND event_type = 'sms.inbound' AND status = 'received'`;
      value = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

interface Step {
  event: string;
  outcome: string;
  contacts?: number;
  last4: string | null;
}

/** take_trusted_reply() as `role`: its value, or "SQLSTATE message". */
const take = async (tx: Tx, role = 'app_worker'): Promise<Step | null | string> => {
  await tx`SAVEPOINT c`;
  try {
    await tx.unsafe(`SET LOCAL ROLE ${role}`);
    const [row] = await tx<{ step: Step | null }[]>`SELECT take_trusted_reply() AS step`;
    await tx`RESET ROLE`;
    await tx`RELEASE SAVEPOINT c`;
    return row!.step;
  } catch (error) {
    await tx`ROLLBACK TO SAVEPOINT c`;
    const e = error as { code?: string; message?: string };
    return `${e.code} ${e.message}`;
  }
};

const member = async (tx: Tx) => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO users (email, first_name, country) VALUES (${`tr.${run}.${n}@example.test`}, 'Ada', 'NG')
    RETURNING id::text AS id`;
  return row!.id;
};

type Status = 'waiting_opt_in' | 'active' | 'opted_out' | 'removed';

/** A contact of `user`; `optIn` is the status its opt-in message reached (none: no message). */
const contact = async (
  tx: Tx,
  user: string,
  phone: string,
  status: Status,
  optIn: 'queued' | 'sent' | 'delivered' | null = 'sent',
  createdAt = new Date(),
) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at,
                                  opted_out_at, removed_at, created_at)
    VALUES (${user}::uuid, 'Contact', ${phone}, 'sms', ${status}::trusted_status_t, now(),
            ${status === 'waiting_opt_in' ? null : new Date()},
            ${status === 'opted_out' ? new Date() : null}, ${status === 'removed' ? new Date() : null},
            ${createdAt})
    RETURNING id::text AS id`;
  if (optIn) {
    await tx`INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel, status)
             VALUES (${row!.id}::uuid, 'outbound', 'opt_in_request', 'sms', ${optIn}::delivery_status_t)`;
  }
  return row!.id;
};

/** A stored Twilio reply, received `ageSeconds` ago. */
const reply = async (tx: Tx, payload: unknown, ageSeconds = 0, eventType = 'sms.inbound') => {
  n += 1;
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, received_at)
    VALUES ('twilio', ${`SM${run}${String(n).padStart(24, '0')}`}, ${eventType}, true,
            ${tx.json(payload as postgres.JSONValue)}, now() - make_interval(secs => ${ageSeconds}))
    RETURNING id::text AS id`;
  return row!.id;
};

const eventOf = async (tx: Tx, id: string) => {
  const [row] = await tx<{ status: string; error: string | null; attempts: number }[]>`
    SELECT status, last_error AS error, attempts FROM webhook_events WHERE id = ${id}::uuid`;
  return row!;
};

const statusOf = async (tx: Tx, id: string) => {
  const [row] = await tx<{ status: string }[]>`
    SELECT status::text AS status FROM trusted_contacts WHERE id = ${id}::uuid`;
  return row!.status;
};

/** The contact's messages other than its opt-in, sorted (one transaction: one created_at). */
const messagesOf = async (tx: Tx, id: string) =>
  (
    await tx<{ m: string }[]>`
      SELECT direction || ':' || kind || ':' || status::text AS m FROM trusted_contact_messages
       WHERE trusted_contact_id = ${id}::uuid AND kind <> 'opt_in_request'`
  )
    .map((r) => r.m)
    .sort();

/** An accepted date of `user` with a live share for `contactId` and a queued date share message. */
const sharedDate = async (tx: Tx, user: string, contactId: string) => {
  const other = await member(tx);
  const [low, high] = [user, other].sort();
  const [chat] = await tx<{ id: string }[]>`
    INSERT INTO conversations (kind, user_a, user_b, state)
    VALUES ('direct_spec', ${low!}::uuid, ${high!}::uuid, 'open') RETURNING id::text AS id`;
  const [venue] = await tx<{ id: string }[]>`
    INSERT INTO venues (name, area, category, location)
    VALUES (${`Reply ${run} ${n}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
    RETURNING id::text AS id`;
  const [m] = await tx<{ id: string }[]>`
    INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at,
                         status, share_with_trusted)
    VALUES ('date', 'Coffee', ${other}::uuid, ${chat!.id}::uuid, ${venue!.id}::uuid,
            now() + interval '1 day', now() + interval '1 day 2 hours', 'accepted', false)
    RETURNING id::text AS id`;
  await tx`
    INSERT INTO meetup_shares (meetup_id, user_id, trusted_contact_id, token_hash, expires_at)
    VALUES (${m!.id}::uuid, ${user}::uuid, ${contactId}::uuid, decode(md5(random()::text) || md5(random()::text), 'hex'),
            now() + interval '2 days')`;
  await tx`
    INSERT INTO trusted_contact_messages (trusted_contact_id, meetup_id, direction, kind, channel)
    VALUES (${contactId}::uuid, ${m!.id}::uuid, 'outbound', 'date_shared', 'sms')`;
  return m!.id;
};

const revokedOf = async (tx: Tx, meetupId: string) => {
  const [row] = await tx<{ revoked: boolean }[]>`
    SELECT revoked_at IS NOT NULL AS revoked FROM meetup_shares WHERE meetup_id = ${meetupId}::uuid`;
  return row!.revoked;
};

describe.skipIf(!ready)('migration 0180: trusted-contact replies', () => {
  afterAll(async () => {
    await owner.end();
  });

  test('YES opts in each contact with the number whose opt-in was sent; one whose opt-in is still queued stays waiting', async () => {
    const seen = await rolledBack(async (tx) => {
      const [a, b, c] = [await member(tx), await member(tx), await member(tx)];
      const phone = '+2348030000701';
      const sent = await contact(tx, a, phone, 'waiting_opt_in', 'sent');
      const delivered = await contact(tx, b, phone, 'waiting_opt_in', 'delivered');
      const notSent = await contact(tx, c, phone, 'waiting_opt_in', 'queued');
      const ev = await reply(tx, { from: phone, reply: 'yes' });
      const step = await take(tx);
      return {
        step,
        statuses: [
          await statusOf(tx, sent),
          await statusOf(tx, delivered),
          await statusOf(tx, notSent),
        ],
        inbound: await messagesOf(tx, sent),
        event: await eventOf(tx, ev),
        id: ev,
      };
    });
    expect(seen.step).toEqual({ event: seen.id, outcome: 'opted_in', contacts: 3, last4: '0701' });
    expect(seen.statuses).toEqual(['active', 'active', 'waiting_opt_in']);
    expect(seen.inbound).toEqual(['inbound:reply_yes:delivered']);
    expect(seen.event).toEqual({ status: 'processed', error: null, attempts: 1 });
  });

  test('YES after STOP changes nothing: the member removes the contact and adds it again', async () => {
    const seen = await rolledBack(async (tx) => {
      const phone = '+2348030000702';
      const stopped = await contact(tx, await member(tx), phone, 'opted_out');
      await reply(tx, { from: phone, reply: 'yes' });
      const step = (await take(tx)) as Step;
      return { outcome: step.outcome, status: await statusOf(tx, stopped) };
    });
    expect(seen).toEqual({ outcome: 'noted', status: 'opted_out' });
  });

  test('rule 15: STOP: every live contact with the number opts out, whichever member; shares revoked, queued messages suppressed, no confirmation of ours (Twilio replies); a removed contact is untouched', async () => {
    const seen = await rolledBack(async (tx) => {
      const phone = '+2348030000703';
      const [a, b, c] = [await member(tx), await member(tx), await member(tx)];
      const older = await contact(tx, a, phone, 'active', 'sent', new Date(Date.now() - 60_000));
      const newer = await contact(tx, b, phone, 'waiting_opt_in', 'queued');
      const removed = await contact(tx, c, phone, 'removed', 'sent', new Date(Date.now() + 60_000));
      const date = await sharedDate(tx, a, older);
      await reply(tx, { from: phone, reply: 'stop' });
      const step = (await take(tx)) as Step;
      const first = {
        outcome: step.outcome,
        statuses: [
          await statusOf(tx, older),
          await statusOf(tx, newer),
          await statusOf(tx, removed),
        ],
        revoked: await revokedOf(tx, date),
        older: await messagesOf(tx, older),
        newer: await messagesOf(tx, newer),
        removed: await messagesOf(tx, removed),
        newerOptIn: (
          await tx<{ status: string }[]>`
            SELECT status::text AS status FROM trusted_contact_messages
             WHERE trusted_contact_id = ${newer}::uuid AND kind = 'opt_in_request'`
        )[0]!.status,
      };
      // A second STOP: noted; still nothing queued.
      await reply(tx, { from: phone, reply: 'stop' });
      const again = (await take(tx)) as Step;
      return { first, again: again.outcome, newerAfter: await messagesOf(tx, newer) };
    });
    expect(seen.first.outcome).toBe('opted_out');
    expect(seen.first.statuses).toEqual(['opted_out', 'opted_out', 'removed']);
    expect(seen.first.revoked).toBe(true);
    expect(seen.first.older).toEqual([
      'inbound:reply_stop:delivered',
      'outbound:date_shared:suppressed',
    ]);
    expect(seen.first.newer).toEqual(['inbound:reply_stop:delivered']);
    expect(seen.first.newerOptIn).toBe('suppressed');
    expect(seen.first.removed).toEqual([]);
    expect(seen.again).toBe('noted');
    expect(seen.newerAfter).toEqual([
      'inbound:reply_stop:delivered',
      'inbound:reply_stop:delivered',
    ]);
  });

  test('any other reply is noted and changes nothing; a number with no live contact is processed with nothing written', async () => {
    const seen = await rolledBack(async (tx) => {
      const phone = '+2348030000704';
      const active = await contact(tx, await member(tx), phone, 'active');
      await reply(tx, { from: phone, reply: 'other' });
      const other = (await take(tx)) as Step;
      const nobody = await reply(tx, { from: '+2348030000799', reply: 'stop' });
      const none = (await take(tx)) as Step;
      const [written] = await tx<{ count: number }[]>`
        SELECT count(*)::int AS count FROM trusted_contact_messages m
          JOIN trusted_contacts t ON t.id = m.trusted_contact_id WHERE t.phone = '+2348030000799'`;
      return {
        other: other.outcome,
        status: await statusOf(tx, active),
        messages: await messagesOf(tx, active),
        none: none.outcome,
        nobody: (await eventOf(tx, nobody)).status,
        written: written!.count,
      };
    });
    expect(seen).toEqual({
      other: 'noted',
      status: 'active',
      messages: ['inbound:reply_other:delivered'],
      none: 'no_contact',
      nobody: 'processed',
      written: 0,
    });
  });

  test('an unreadable payload is failed with nothing applied; the oldest due event goes first; nothing due is NULL; other types and providers are left alone', async () => {
    const seen = await rolledBack(async (tx) => {
      const phone = '+2348030000705';
      const active = await contact(tx, await member(tx), phone, 'active');
      const late = await reply(tx, { from: phone, reply: 'stop' }, 0);
      const bad = await reply(tx, { from: 'MTN', reply: 'stop' }, 30);
      const badReply = await reply(tx, { from: phone, reply: 'maybe' }, 20);
      const ignored = await reply(tx, { reply: 'stop' }, 40, 'sms.inbound_other');
      const steps = [await take(tx), await take(tx), await take(tx), await take(tx)];
      return {
        steps: steps.map((s) => (s && typeof s === 'object' ? [s.event, s.outcome, s.last4] : s)),
        ids: { late, bad, badReply },
        bad: await eventOf(tx, bad),
        ignored: (await eventOf(tx, ignored)).status,
        status: await statusOf(tx, active),
      };
    });
    expect(seen.steps).toEqual([
      [seen.ids.bad, 'unreadable', null],
      [seen.ids.badReply, 'unreadable', null],
      [seen.ids.late, 'opted_out', '0705'],
      null,
    ]);
    expect(seen.bad).toEqual({ status: 'failed', error: 'unreadable_payload', attempts: 1 });
    expect(seen.ignored).toBe('received');
    expect(seen.status).toBe('opted_out');
  });

  test('the edges: another provider is left alone; a removed contact stays out on YES; a STOP touches only its own number and never what was already sent', async () => {
    const seen = await rolledBack(async (tx) => {
      // Another vendor's inbound row of the same type is not Twilio's to take.
      n += 1;
      const [termii] = await tx<{ id: string }[]>`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload, received_at)
        VALUES ('termii', ${`tm-${run}-${n}`}, 'sms.inbound', true,
                ${tx.json({ from: '+2348030000707', reply: 'stop' })}, now() - interval '1 hour')
        RETURNING id::text AS id`;
      // YES: a live waiting contact opts in; a removed one with the same number, its opt-in sent, does not.
      const yesPhone = '+2348030000707';
      const live = await contact(tx, await member(tx), yesPhone, 'waiting_opt_in', 'sent');
      const removed = await contact(tx, await member(tx), yesPhone, 'waiting_opt_in', 'sent');
      await tx`UPDATE trusted_contacts SET removed_at = now() WHERE id = ${removed}::uuid`;
      await reply(tx, { from: yesPhone, reply: 'yes' });
      const yes = (await take(tx)) as Step;
      // STOP from one number: another number's share and a message already sent are untouched.
      const a = await member(tx);
      const stopping = await contact(tx, a, '+2348030000708', 'active');
      const other = await contact(tx, a, '+2348030000709', 'active');
      const stoppingDate = await sharedDate(tx, a, stopping);
      const otherDate = await sharedDate(tx, a, other);
      await tx`UPDATE trusted_contact_messages SET status = 'sent'
                WHERE trusted_contact_id = ${stopping}::uuid AND kind = 'date_shared'`;
      await reply(tx, { from: '+2348030000708', reply: 'stop' });
      const stop = (await take(tx)) as Step;
      const after = await take(tx);
      return {
        termii: (await eventOf(tx, termii!.id)).status,
        yes: yes.outcome,
        live: await statusOf(tx, live),
        removed: await statusOf(tx, removed),
        stop: stop.outcome,
        after,
        revoked: [await revokedOf(tx, stoppingDate), await revokedOf(tx, otherDate)],
        stoppingMessages: await messagesOf(tx, stopping),
        otherMessages: await messagesOf(tx, other),
      };
    });
    expect(seen.termii).toBe('received');
    expect(seen.after).toBeNull();
    expect([seen.yes, seen.live, seen.removed]).toEqual(['opted_in', 'active', 'waiting_opt_in']);
    expect(seen.stop).toBe('opted_out');
    expect(seen.revoked).toEqual([true, false]);
    expect(seen.stoppingMessages).toEqual([
      'inbound:reply_stop:delivered',
      'outbound:date_shared:sent',
    ]);
    expect(seen.otherMessages).toEqual(['outbound:date_shared:queued']);
  });

  test('only the worker may take replies or opt a number out', async () => {
    const seen = await rolledBack(async (tx) => {
      await reply(tx, { from: '+2348030000706', reply: 'yes' });
      const optOut = async (role: string) => {
        await tx`SAVEPOINT o`;
        try {
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          const [row] = await tx<
            { n: number }[]
          >`SELECT opt_out_trusted_number('+2348030000706') AS n`;
          await tx`RESET ROLE`;
          await tx`RELEASE SAVEPOINT o`;
          return row!.n;
        } catch (error) {
          await tx`ROLLBACK TO SAVEPOINT o`;
          return (error as { code?: string }).code;
        }
      };
      return [
        await take(tx, 'app_api'),
        await take(tx, 'app_admin_api'),
        await optOut('app_api'),
        await optOut('app_admin_api'),
        await optOut('app_worker'),
      ];
    });
    expect(seen.map((s) => String(s).split(' ')[0])).toEqual([
      '42501',
      '42501',
      '42501',
      '42501',
      '0',
    ]);
  });
});
