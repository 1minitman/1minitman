import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import {
  postgresCandidateSource,
  postgresRestrictionCheck,
  postgresSpecLedger,
  specQuotaPort,
} from './index';

// P-0621 (TRX-404) on PostgreSQL, as app_api: the candidate source maps discovery_candidates()
// (migration 0194; its rules are proved in packages/db's change-set-0194.test.ts) and passes the
// deal-breaker entitlement through; account_restriction_live() agrees with the API's
// postgresRestrictionCheck on the same rows, so the two copies of the predicate cannot drift
// (coordinator, 17 Dec 2026); the quota port counts today's served cards not reacted to and builds
// the cap body by role. Members sit at a random spot in the Southern Ocean; every row is synthetic
// and goes with its fixture members.

const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);

describe.skipIf(!ready)('the deck’s adapters on PostgreSQL (P-0621)', () => {
  let database: Database;
  let owner: postgres.Sql;
  const run = randomUUID().slice(0, 8);
  const users: string[] = [];
  const SET = `test_${run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}_deck`;
  const LAT = -55 - Math.random() * 5;
  const LON = -170 + Math.random() * 340;

  beforeAll(() => {
    database = createDatabase({
      url: urls.member ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 2,
    });
    owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
  });

  afterAll(async () => {
    if (users.length > 0)
      await owner`DELETE FROM users WHERE id = ANY(${`{${users.join(',')}}`}::uuid[])`;
    await owner`DELETE FROM option_sets WHERE key = ${SET}`;
    await owner.end();
    await database.close();
  });

  const member = async (gender: 'man' | 'woman', interestedIn: 'men' | 'women', km = 0.5) => {
    const id = randomUUID();
    users.push(id);
    await owner`INSERT INTO users (id, email, first_name, status, last_active_at)
                VALUES (${id}, ${`deck-${run}-${id.slice(0, 8)}@example.test`}, 'Test', 'active', now())`;
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location)
      VALUES (${id}, ${`Deck${'abcdefghijklmnop'[users.length % 16]}`}, current_date - interval '30 years',
              ${gender}::gender_t, ${interestedIn}::interest_t, 'long_term',
              ${`SRID=4326;POINT(${LON} ${LAT + km * 0.009})`}::geography)`;
    return id;
  };

  test('candidates: card-safe facts in the query’s order; the deal-breaker entitlement is passed through', async () => {
    const viewer = await member('woman', 'men', 0);
    const candidate = await member('man', 'women');
    const asked: string[] = [];
    const source = (premium: boolean) =>
      postgresCandidateSource(database, {
        dealbreakers: (id) => (asked.push(id), Promise.resolve(premium)),
      });
    const mine = <T extends { userId: string }>(list: T[]) =>
      list.filter((c) => c.userId === candidate);
    expect(mine(await source(false).candidates(viewer, 'for_you', 50))).toEqual([
      {
        userId: candidate,
        spotlight: false,
        sharedSpecs: [],
        lastActive: 'today',
        distanceBand: '2',
      },
    ]);
    // A saved deal-breaker the candidate does not meet removes them only with the entitlement.
    await owner`INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
                VALUES (${SET}, 'test.deck', NULL, true)`;
    await owner`INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
                VALUES (${SET}, 'yes', 'test.yes', 1, false)`;
    await owner`INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
                VALUES (${viewer}, ${SET}, true)`;
    await owner`INSERT INTO partner_preference_options (user_id, option_id, set_key)
                SELECT ${viewer}, id, set_key FROM options WHERE set_key = ${SET}`;
    expect(mine(await source(false).candidates(viewer, 'for_you', 50))).toHaveLength(1);
    expect(mine(await source(true).candidates(viewer, 'for_you', 50))).toEqual([]);
    expect(asked).toEqual([viewer, viewer, viewer]);
  });

  test('account_restriction_live() agrees with postgresRestrictionCheck on every kind of row', async () => {
    const cases: Record<string, string> = {};
    const restrict = async (
      name: string,
      fields: { scope: string; starts: string; ends?: string; lifted?: boolean },
    ) => {
      const id = await member('man', 'women');
      cases[name] = id;
      await owner`
        INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at, ends_at, lifted_at)
        VALUES (${id}, 'restricted', ${`{${fields.scope}}`}::text[], 'moderator', 'test',
                now() + ${fields.starts}::interval,
                ${fields.ends === undefined ? null : fields.ends}::interval + now(),
                ${fields.lifted ? new Date() : null})`;
    };
    await restrict('live', { scope: 'discovery', starts: '-1 hour' });
    await restrict('lifted', { scope: 'discovery', starts: '-1 hour', lifted: true });
    await restrict('ended', { scope: 'discovery', starts: '-2 hours', ends: '-1 hour' });
    await restrict('endsLater', { scope: 'discovery', starts: '-2 hours', ends: '1 hour' });
    await restrict('future', { scope: 'discovery', starts: '1 hour' });
    await restrict('otherScope', { scope: 'group_posts', starts: '-1 hour' });
    cases.none = await member('man', 'women');
    const check = postgresRestrictionCheck(database);
    const both: Record<string, [boolean, boolean]> = {};
    for (const [name, id] of Object.entries(cases)) {
      for (const scope of ['discovery', 'group_posts'] as const) {
        const [row] = await owner<
          { live: boolean }[]
        >`SELECT account_restriction_live(${id}, ${scope}) AS live`;
        both[`${name}/${scope}`] = [row!.live, await check.restrictedFrom(id, scope)];
      }
    }
    for (const [key, [sqlSays, apiSays]] of Object.entries(both))
      expect({ key, sqlSays }).toEqual({ key, sqlSays: apiSays });
    expect(
      Object.entries(both)
        .filter(([, [live]]) => live)
        .map(([key]) => key)
        .sort(),
    ).toEqual(['endsLater/discovery', 'live/discovery', 'otherScope/group_posts']);
  });

  test('the quota port: outstanding is today’s served cards not reacted to today; the cap body by role', async () => {
    const viewer = await member('woman', 'men', 0);
    const [reactedToday, reactedBefore, notReacted] = [
      await member('man', 'women'),
      await member('man', 'women'),
      await member('man', 'women'),
    ];
    await owner`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, created_at)
      VALUES (${viewer}, ${reactedToday}, 'like', ${randomUUID()}, now()),
             (${viewer}, ${reactedBefore}, 'pass', ${randomUUID()}, now() - interval '3 days')`;
    const [day] = await owner<{ d: string }[]>`
      SELECT to_char((now() AT TIME ZONE p.timezone)::date, 'YYYY-MM-DD') AS d
        FROM profiles p WHERE p.user_id = ${viewer}`;
    const keys: string[] = [];
    const port = specQuotaPort({
      database,
      quota: {
        remaining: () => Promise.resolve({ used: 4, limit: 25, remaining: 21 }),
        capPayload: () => ({ upsell: 'unused', used: 0, limit: 0 }),
      },
      ledger: postgresSpecLedger(database),
      redis: {
        send: (_command: string, args: string[]) => {
          keys.push(args[0]!);
          return Promise.resolve([reactedToday, reactedBefore, notReacted, 'not-a-uuid']);
        },
      } as never,
      prefix: 'test:',
    });
    expect(await port.outstanding(viewer, day!.d)).toBe(2);
    expect(keys).toEqual([`test:feed:served:${viewer}:${day!.d}`]);
    expect(await port.remaining(viewer, day!.d)).toEqual({ used: 4, limit: 25, remaining: 21 });
    // BASIC (no Black Badge yet): the reaction route's own body, upsell B0.
    expect(await port.capProblem(viewer, 25, 25)).toEqual({ upsell: 'B0', used: 25, limit: 25 });
    const empty = specQuotaPort({
      database,
      quota: {
        remaining: () => Promise.reject(new Error('unused')),
        capPayload: () => ({ upsell: '', used: 0, limit: 0 }),
      },
      ledger: postgresSpecLedger(database),
      redis: { send: () => Promise.resolve([]) } as never,
    });
    expect(await empty.outstanding(viewer, day!.d)).toBe(0);
  });
});
