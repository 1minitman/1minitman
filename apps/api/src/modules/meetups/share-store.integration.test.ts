import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, mintShareToken, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createMeetups, createSharePage, postgresMeetupsStore, postgresShareStore } from './index';

// MOD-13-API-06 (P-0577; TRX-362) on PostgreSQL: a date accepted with sharing on gives the
// creator's active contact a share (0172); once the sender job's mint puts a token's hash on it,
// the public page shows the date through the member API's login with no member, and counts the
// view; a newer token kills the older link (rule 19).

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

describe.skipIf(!memberUrl || !ownerUrl)('the share page on PostgreSQL', () => {
  let database: Database;
  let owner: postgres.Sql;
  const users: string[] = [];
  let venue = '';
  let n = 0;

  const person = async (name: string) => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, first_name, country, is_verified, verified_at)
      VALUES (${`shs.${run}.${n}@example.test`}, ${name}, 'NG', true, now()) RETURNING id::text AS id`;
    users.push(row!.id);
    return row!.id;
  };

  beforeAll(async () => {
    database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const [v] = await owner<{ id: string }[]>`
      INSERT INTO venues (name, area, category, location)
      VALUES (${`Share ${run}`}, 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)') RETURNING id::text AS id`;
    venue = v!.id;
  });
  afterAll(async () => {
    if (users.length > 0) {
      await owner`DELETE FROM meetups WHERE created_by = ANY(${users}::uuid[])`;
      await owner`DELETE FROM messages WHERE sender_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM conversations WHERE user_a = ANY(${users}::uuid[]) OR user_b = ANY(${users}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${users}::uuid[])`;
    }
    if (venue) await owner`DELETE FROM venues WHERE id = ${venue}::uuid`;
    await owner.end();
    await database.close();
  });

  test('accepted with sharing on: the minted link shows the date and counts the view; an older link is a 404', async () => {
    const [a, b] = [await person('Ada'), await person('Bola')];
    // P-1030: the page names the match by nickname, never by the legal first name.
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention)
      VALUES (${b}::uuid, 'Bee', DATE '1995-01-01', 'woman', 'men', 'long_term')`;
    const [low, high] = a < b ? [a, b] : [b, a];
    const [chat] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    await owner`
      INSERT INTO conversation_participants (conversation_id, user_id, holds_slot, slot_acquired_at)
      VALUES (${chat!.id}, ${a}, true, now()), (${chat!.id}, ${b}, true, now())`;
    const [sister] = await owner<{ id: string }[]>`
      INSERT INTO trusted_contacts (user_id, name, phone, channel, status, opt_in_sent_at, opted_in_at)
      VALUES (${a}, 'Sister', '+2348030000301', 'sms', 'active', now(), now()) RETURNING id::text AS id`;
    const meetups = createMeetups({
      store: postgresMeetupsStore(database),
      entitlements: { resolve: () => Promise.resolve({ entitlements: {} }) } as never,
    });
    const created = await meetups.create(a, {
      kind: 'date',
      title: 'Coffee',
      venue_id: venue,
      starts_at: inHours(24),
      conversation_id: chat!.id,
      share_with_trusted: true,
    });
    await meetups.respond(b, created.id, { status: 'going', added_to_calendar: false });
    // The sender job's mint (MOD-13-WRK-03): a token's hash on the contact's share.
    const mint = async () => {
      const { token, hash } = mintShareToken();
      await owner`UPDATE meetup_shares SET token_hash = ${hash}
                   WHERE meetup_id = ${created.id}::uuid AND trusted_contact_id = ${sister!.id}::uuid`;
      return token;
    };
    const page = createSharePage({ store: postgresShareStore(database) });
    const first = await mint();
    const shown = await page.read(first);
    expect(shown).toMatchObject({
      kind: 'date_shared',
      meetup: { title: 'Coffee' },
      venue: { area: 'Lekki' },
      match: { nickname: 'Bee', first_name: null, verified: true },
      member_phone: null,
      coarse_area: null,
    });
    const [count] = await owner<{ n: number }[]>`
      SELECT view_count AS n FROM meetup_shares WHERE meetup_id = ${created.id}::uuid`;
    expect(count!.n).toBe(1);
    const second = await mint();
    await expect(page.read(first)).rejects.toMatchObject({ code: 'not_found' });
    expect((await page.read(second)).kind).toBe('date_shared');
  });
});
