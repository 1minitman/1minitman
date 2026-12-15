import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, withWorkerTx, type Database } from '@1minitman/db';
import type { SmsMessage, SmsSender } from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { databaseTestsReady, locked, workerUrl } from '../platform/test-database';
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

  test('the pass applies a STOP before it sends: the opt-in still queued is suppressed and only the confirmation is sent', async () => {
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
    // Only this contact's messages: the confirmation the STOP queues is one of them.
    const mine = async () =>
      (
        await db.db.execute<{ id: string }>(sql`
          SELECT id::text AS id FROM trusted_contact_messages
           WHERE trusted_contact_id = ${c!.id}::uuid AND direction = 'outbound'`)
      ).map((r) => r.id);
    let onlyIds = await mine();
    // Refreshed before each transaction, so the confirmation the STOP queues is in scope.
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
    expect(pass).toEqual({ replies: { opted_out: 1 }, messages: { sent: 1 } });
    expect(await takeTrustedReply(tx)).toBeNull();
    expect(sent).toEqual([{ to: phone, body: '[T_STOP]' }]);
  });
});
