import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import type { SmsMessage, SmsSender } from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
import type { MemberEvents, MemberFrame } from '../realtime/member-events';
import type { TrustedKind } from './trusted-contacts';
import { takeTrustedReply, trustedContactsPass } from './trusted-replies';

// MOD-13-API-07 (P-0586; rule 15; TRX-371) as app_worker: a stored STOP is applied before the
// sender's pass, so what was queued for the contact is suppressed and only the stop confirmation
// goes out. The database's rules are proved in packages/db (change-set-0180.test.ts).

const run = crypto.randomUUID().slice(0, 8);
const CODES: Record<TrustedKind, string> = {
  opt_in_request: 'T_OPT',
  date_shared: 'T_SHARE',
  missed_checkin: 'T_MISSED',
  stop_confirmation: 'T_STOP',
};

describe.skipIf(!databaseTestsReady)('trusted-contact replies in notifications.deliver', () => {
  let db: Database;
  const tx = <T>(fn: Parameters<typeof withWorkerTx<T>>[1]) => withWorkerTx(db, fn);

  beforeAll(() => {
    db = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 3 });
  });
  afterAll(async () => {
    await locked(async () => {
      await db.db.execute(sql`DELETE FROM webhook_events WHERE provider = 'twilio'
                               AND event_id LIKE ${`SM${run}%`}`);
      await db.db.execute(sql`DELETE FROM users WHERE email LIKE ${`trw.${run}.%`}`);
    });
    await db.close();
  });

  test('the pass applies a STOP before it sends: the opt-in still queued is suppressed and nothing is sent (Twilio confirms the STOP)', async () => {
    const [u] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, status, onboarding_step)
      VALUES (${`trw.${run}.1@example.test`}, 'Ada', 'active', 10) RETURNING id::text AS id`);
    const phone = '+2348030000801';
    const [c] = await db.db.execute<{ id: string }>(sql`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${u!.id}::uuid, 'Contact', ${phone}, 'sms', 'waiting_opt_in', now(), NULL)
      RETURNING id::text AS id`);
    await db.db.execute(sql`
      INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel)
      VALUES (${c!.id}::uuid, 'outbound', 'opt_in_request', 'sms')`);
    await db.db.execute(sql`
      INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
      VALUES ('twilio', ${`SM${run}${'0'.repeat(24)}`}, 'sms.inbound', true,
              ${JSON.stringify({ from: phone, reply: 'stop' })}::jsonb)`);

    const sent: SmsMessage[] = [];
    const sender: SmsSender = {
      provider: 'console',
      send: (m) => {
        sent.push(m);
        return Promise.resolve({ provider: 'console', providerMessageId: `pm-${sent.length}` });
      },
    };
    // Only this contact's messages.
    const mine = async () =>
      (
        await db.db.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM trusted_contact_messages
           WHERE trusted_contact_id = ${c!.id}::uuid AND direction = 'outbound'`)
      ).map((r) => r.id);
    let onlyIds = await mine();
    // Refreshed before each transaction, so a message queued during the pass is in scope.
    const scoped: typeof tx = async (fn) => {
      onlyIds = await mine();
      return tx(fn);
    };
    const pass = await trustedContactsPass(
      scoped,
      {
        smsVendor: () => Promise.resolve('console'),
        smsSenders: { console: sender },
        templates: CODES,
        render: (_tx, input) => Promise.resolve({ body: `[${input.code}]` }),
        linkBase: 'https://site.example.test',
        get onlyIds() {
          return onlyIds;
        },
      },
      () => false,
    );
    expect(pass).toEqual({ replies: { opted_out: 1 }, messages: {} });
    expect(await takeTrustedReply(tx)).toBeNull();
    expect(sent).toEqual([]);
  });

  test('P-1367: a YES tells the contact’s member it is active; a STOP tells each member with the number, once each', async () => {
    const frames: MemberFrame[] = [];
    const events: MemberEvents = {
      publish: (batch) => {
        frames.push(...batch);
        return Promise.resolve(0);
      },
      close: () => {},
    };
    const member = async (k: number) => {
      const [row] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step)
        VALUES (${`trw.${run}.${k}@example.test`}, 'Ada', 'active', 10) RETURNING id::text AS id`);
      return row!.id;
    };
    const contact = async (user: string, phone: string, status: 'waiting_opt_in' | 'active') => {
      const [row] = await db.db.execute<{ id: string }>(sql`
        INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
        VALUES (${user}::uuid, 'Contact', ${phone}, 'sms', ${status}, now(),
                ${status === 'active' ? sql`now() - interval '1 day'` : sql`NULL`})
        RETURNING id::text AS id`);
      return row!.id;
    };
    const reply = (k: number, phone: string, text: string) =>
      db.db.execute(sql`
        INSERT INTO webhook_events (provider, event_id, event_type, signature_valid, payload)
        VALUES ('twilio', ${`SM${run}${String(k).padStart(24, '0')}`}, 'sms.inbound', true,
                ${JSON.stringify({ from: phone, reply: text })}::jsonb)`);
    const [ada, bisi, chi] = [await member(11), await member(12), await member(13)];
    const yesPhone = '+2348030000811';
    const stopPhone = '+2348030000812';
    const waiting = await contact(ada, yesPhone, 'waiting_opt_in');
    // YES opts in only where the opt-in request went out (0304).
    await db.db.execute(sql`
      INSERT INTO trusted_contact_messages (trusted_contact_id, direction, kind, channel, status)
      VALUES (${waiting}::uuid, 'outbound', 'opt_in_request', 'sms', 'sent')`);
    const ofBisi = await contact(bisi, stopPhone, 'active');
    const ofChi = await contact(chi, stopPhone, 'active');

    await reply(1, yesPhone, 'yes');
    const yes = await takeTrustedReply(tx, events);
    expect(yes?.outcome).toBe('opted_in');
    expect(frames).toEqual([
      { userId: ada, type: 'trusted_contact.updated', data: { id: waiting, status: 'active' } },
    ]);

    frames.length = 0;
    await reply(2, stopPhone, 'stop');
    const stop = await takeTrustedReply(tx, events);
    expect(stop?.outcome).toBe('opted_out');
    expect(frames).toEqual(
      [
        {
          userId: bisi,
          type: 'trusted_contact.updated',
          data: { id: ofBisi, status: 'opted_out' },
        },
        { userId: chi, type: 'trusted_contact.updated', data: { id: ofChi, status: 'opted_out' } },
      ].sort((x, y) => (x.data.id < y.data.id ? -1 : 1)),
    );
    // Nothing else changed, so nothing else is told; and with no publisher nothing is sent.
    frames.length = 0;
    expect(await takeTrustedReply(tx, events)).toBeNull();
    expect(frames).toEqual([]);
  });
});
