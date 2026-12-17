import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createTrustedContacts, postgresTrustedContactsStore } from './index';

// MOD-13-API-05 (P-0568; TRX-353) on PostgreSQL through the member login: the add, the list under
// 0080's own-row policy (never another member's contacts) and the remove, over 0165's definers.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !ownerUrl)('trusted contacts on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let n = 0;
  const contacts = () => createTrustedContacts({ store: postgresTrustedContactsStore(database) });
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
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  test('add, list (own only), a refused fourth, remove', async () => {
    const [a, b] = [await person(), await person()];
    const c = contacts();
    const first = await c.add(a, { name: 'Sister', phone: '+2348030000101', channel: 'sms' });
    expect(first).toMatchObject({
      name: 'Sister',
      channel: 'sms',
      status: 'waiting_opt_in',
      relationship: null,
    });
    await c.add(a, {
      name: 'Brother',
      phone: '+2348030000102',
      channel: 'whatsapp',
      relationship: 'brother',
    });
    await c.add(a, { name: 'Friend', phone: '+2348030000103', channel: 'whatsapp' });
    await expect(
      c.add(a, { name: 'Fourth', phone: '+2348030000104', channel: 'whatsapp' }),
    ).rejects.toMatchObject({ code: 'illegal_state' });
    expect((await c.list(a)).items.map((i) => i.name)).toEqual(['Sister', 'Brother', 'Friend']);
    expect((await c.list(b)).items).toEqual([]);
    await expect(c.remove(b, first.id)).rejects.toMatchObject({ code: 'not_found' });
    await c.remove(a, first.id);
    await c.remove(a, first.id);
    expect((await c.list(a)).items.map((i) => i.name)).toEqual(['Brother', 'Friend']);
  });
});
