import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { postgresMeetupEventsStore } from './index';

// P-1365 (TRX-1140) on PostgreSQL: the store reads 0366's `meetup_update_audience()` in the
// acting member's context through the member login, and with no member for the console (here the
// owner's login, which the definer admits as it does the console's row-security bypass). A member
// who is not a party to the meet-up is refused.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);

describe.skipIf(!memberUrl || !ownerUrl)('meetup.updated audience on PostgreSQL', () => {
  let member: Database;
  let console: Database;
  let owner: postgres.Sql;
  const made = { users: [] as string[], conversations: [] as string[], venues: [] as string[] };
  let n = 0;

  const person = async () => {
    n += 1;
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO users (email, country) VALUES (${`mev.${run}.${n}@example.test`}, 'NG')
      RETURNING id::text AS id`;
    made.users.push(row!.id);
    return row!.id;
  };

  /** A date by `a` with `b`, in their conversation, with b's RSVP. */
  const date = async (a: string, b: string) => {
    const [venue] = await owner<{ id: string }[]>`
      INSERT INTO venues (name, area, category, location)
      VALUES ('Synthetic cafe', 'Lekki', 'cafe', 'SRID=4326;POINT(3.4219 6.4281)')
      RETURNING id::text AS id`;
    made.venues.push(venue!.id);
    const [low, high] = a < b ? [a, b] : [b, a];
    const [conversation] = await owner<{ id: string }[]>`
      INSERT INTO conversations (kind, user_a, user_b, state)
      VALUES ('direct_spec', ${low}, ${high}, 'open') RETURNING id::text AS id`;
    made.conversations.push(conversation!.id);
    await owner`
      INSERT INTO conversation_participants (conversation_id, user_id)
      VALUES (${conversation!.id}, ${a}), (${conversation!.id}, ${b})`;
    const [meetup] = await owner<{ id: string }[]>`
      INSERT INTO meetups (kind, title, created_by, conversation_id, venue_id, starts_at, ends_at, status)
      VALUES ('date', 'Coffee', ${a}, ${conversation!.id}, ${venue!.id},
              now() + interval '1 day', now() + interval '1 day 2 hours', 'scheduled')
      RETURNING id::text AS id`;
    await owner`INSERT INTO meetup_rsvps (meetup_id, user_id) VALUES (${meetup!.id}, ${b})`;
    return meetup!.id;
  };

  beforeAll(() => {
    member = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
    console = createDatabase({ url: ownerUrl!, surface: 'admin', appEnv: 'local' });
    owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
  });
  afterAll(async () => {
    if (made.users.length > 0) {
      await owner`DELETE FROM meetups WHERE created_by = ANY(${made.users}::uuid[])`;
      await owner`DELETE FROM conversations WHERE id = ANY(${made.conversations}::uuid[])`;
      await owner`DELETE FROM venues WHERE id = ANY(${made.venues}::uuid[])`;
      await owner`DELETE FROM role_history WHERE user_id = ANY(${made.users}::uuid[])`;
      await owner`DELETE FROM users WHERE id = ANY(${made.users}::uuid[])`;
    }
    await owner.end();
    await member.close();
    await console.close();
  });

  test('a party reads both members of the date; the console reads the same; a non-party is refused', async () => {
    const [a, b, outsider] = [await person(), await person(), await person()];
    const meetup = await date(a, b);
    const store = postgresMeetupEventsStore(member, console);
    const both = [a, b].sort();
    expect(await store.audience(a, meetup)).toEqual(both);
    expect(await store.audience(b, meetup)).toEqual(both);
    expect(await store.audience(null, meetup)).toEqual(both);
    await expect(store.audience(outsider, meetup)).rejects.toMatchObject({
      cause: { code: '42501' },
    });
  });

  test('after a block, only the creator remains, whoever asks', async () => {
    const [a, b] = [await person(), await person()];
    const meetup = await date(a, b);
    await owner`INSERT INTO blocks (blocker_id, blocked_id, surface) VALUES (${b}, ${a}, 'spec_profile')`;
    const store = postgresMeetupEventsStore(member, console);
    expect(await store.audience(b, meetup)).toEqual([a]);
    expect(await store.audience(null, meetup)).toEqual([a]);
    await owner`DELETE FROM blocks WHERE blocker_id = ${b}::uuid`;
  });
});
