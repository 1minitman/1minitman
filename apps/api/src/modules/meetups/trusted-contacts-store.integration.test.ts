import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createTrustedContacts, postgresTrustedContactsStore } from './index';

// MOD-13-API-05 (P-0568; TRX-353) on PostgreSQL through the member login: the add, the list under
// 0080's own-row policy (never another member's contacts) and the remove, over 0165's definers.
// P-1283 (TRX-1057; TRX-019): the member's `trusted_contact` consent record, LG4, written with them.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !ownerUrl)('trusted contacts on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let n = 0;
  let version: string | null = 'privacy-v-test';
  const contacts = () =>
    createTrustedContacts({
      store: postgresTrustedContactsStore(database),
      privacyVersion: () => Promise.resolve(version),
    });
  const origin = { ip: '203.0.113.7', userAgent: 'test-agent' };
  const consents = (user: string) =>
    owner<
      { action: string; version: string; screen: string; ip: string | null; ua: string | null }[]
    >`
      SELECT action::text AS action, version, screen_code AS screen, host(ip) AS ip,
             user_agent AS ua
        FROM consent_records WHERE user_id = ${user}::uuid AND kind = 'trusted_contact'
       ORDER BY created_at, id`.then((rows) => rows.map((r) => ({ ...r })));
  const person = async () => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`tcs.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (users.length > 0) {
      // consent_records is append-only; the test rows go as the erasure job removes them.
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE user_id = ANY(${users}::uuid[])`;
      });
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  test('add, list (own only), a refused fourth, remove', async () => {
    const [a, b] = [await person(), await person()];
    const c = contacts();
    const first = await c.add(
      a,
      { name: 'Sister', phone: '+2348030000101', channel: 'sms' },
      origin,
    );
    expect(first).toMatchObject({
      name: 'Sister',
      channel: 'sms',
      status: 'waiting_opt_in',
      relationship: null,
    });
    await c.add(
      a,
      {
        name: 'Brother',
        phone: '+2348030000102',
        channel: 'whatsapp',
        relationship: 'brother',
      },
      origin,
    );
    await c.add(a, { name: 'Friend', phone: '+2348030000103', channel: 'whatsapp' }, origin);
    await expect(
      c.add(a, { name: 'Fourth', phone: '+2348030000104', channel: 'whatsapp' }, origin),
    ).rejects.toMatchObject({ code: 'illegal_state' });
    expect((await c.list(a)).items.map((i) => i.name)).toEqual(['Sister', 'Brother', 'Friend']);
    expect((await c.list(b)).items).toEqual([]);
    await expect(c.remove(b, first.id, origin)).rejects.toMatchObject({ code: 'not_found' });
    await c.remove(a, first.id, origin);
    await c.remove(a, first.id, origin);
    expect((await c.list(a)).items.map((i) => i.name)).toEqual(['Brother', 'Friend']);
  });

  test('P-1283: each add writes one granted trusted_contact record (LG4, the served version, the request); a refused add writes none', async () => {
    const a = await person();
    const c = contacts();
    await c.add(a, { name: 'Sister', phone: '+2348030000201', channel: 'sms' }, origin);
    expect(await consents(a)).toEqual([
      {
        action: 'granted',
        version: 'privacy-v-test',
        screen: 'LG4',
        ip: '203.0.113.7',
        ua: 'test-agent',
      },
    ]);
    // A duplicate number is refused (409): no record.
    await expect(
      c.add(a, { name: 'Again', phone: '+2348030000201', channel: 'sms' }, origin),
    ).rejects.toMatchObject({ code: 'illegal_state' });
    expect(await consents(a)).toHaveLength(1);
    // No published Privacy Policy: 503, and neither the contact nor a record is written.
    version = null;
    try {
      await expect(
        c.add(a, { name: 'Brother', phone: '+2348030000202', channel: 'sms' }, origin),
      ).rejects.toMatchObject({ code: 'dependency_unavailable' });
    } finally {
      version = 'privacy-v-test';
    }
    expect((await c.list(a)).items).toHaveLength(1);
    expect(await consents(a)).toHaveLength(1);
  });

  test("P-1283: removing the last live contact writes one withdrawn record with the grant's version; removing one of two, a repeat or another member's contact writes none", async () => {
    const [a, b] = [await person(), await person()];
    const c = contacts();
    const first = await c.add(
      a,
      { name: 'Sister', phone: '+2348030000301', channel: 'sms' },
      origin,
    );
    version = 'privacy-v-later';
    const second = await c
      .add(a, { name: 'Brother', phone: '+2348030000302', channel: 'whatsapp' }, origin)
      .finally(() => {
        version = 'privacy-v-test';
      });
    // One of two: the member still has a live contact, so nothing is withdrawn.
    await c.remove(a, first.id, origin);
    expect((await consents(a)).map((r) => r.action)).toEqual(['granted', 'granted']);
    // Another member removing it: refused, no record for either.
    await expect(c.remove(b, second.id, origin)).rejects.toMatchObject({ code: 'not_found' });
    expect(await consents(b)).toEqual([]);
    // The last one: one withdrawal, carrying the latest grant's version.
    await c.remove(a, second.id, { ip: null, userAgent: null });
    // A repeat, and a contact already removed: nothing more.
    await c.remove(a, second.id, origin);
    await c.remove(a, first.id, origin);
    expect(await consents(a)).toEqual([
      {
        action: 'granted',
        version: 'privacy-v-test',
        screen: 'LG4',
        ip: '203.0.113.7',
        ua: 'test-agent',
      },
      {
        action: 'granted',
        version: 'privacy-v-later',
        screen: 'LG4',
        ip: '203.0.113.7',
        ua: 'test-agent',
      },
      { action: 'withdrawn', version: 'privacy-v-later', screen: 'LG4', ip: null, ua: null },
    ]);
  });
});
