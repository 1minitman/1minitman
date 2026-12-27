import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createDeck } from './application/deck';
import type { DeckCache, DeckTab } from './application/deck-ports';
import type { DeckCandidate } from './domain/deck';
import { postgresCandidateSource } from './infrastructure/deck-adapters';
import { postgresDeckReader } from './infrastructure/deck-reader';
import { DECK_EXCLUSIONS, type DeckExclusion } from './infrastructure/deck-recheck';

// P-1155 (TRX-929) on PostgreSQL, as app_api: cached deck pages recheck every exclusion rule of
// discovery_candidates() that `DECK_EXCLUSIONS` marks `page`. The function's definition is pinned
// by md5, so a change to it fails here until the list is reviewed. For each rule: a viewer, a
// candidate and a control the function returns are cached; the rule is then met; the function no
// longer returns the candidate (the rule is the function's), and the deck, serving from the cached
// list, shows the control only. `list` rules are proved on the function. Members sit at a random
// spot in the Southern Ocean per case; every row is synthetic and goes with its fixture members.

/**
 * md5(pg_get_functiondef('discovery_candidates(uuid, text, integer, boolean)')), migration 0333.
 * A new definition: review `DECK_EXCLUSIONS` and `deckRecheck` against its pool, add a case below
 * for each new rule, then re-pin.
 */
const DISCOVERY_CANDIDATES_MD5 = 'd9061676b2fabe1f916e3bd699b83a29';

const urls = { member: process.env.DATABASE_URL, owner: process.env.DATABASE_MIGRATION_URL };
const ready = Boolean(urls.member && urls.owner);

interface Pair {
  viewer: string;
  target: string;
  control: string;
}

interface Case {
  tab?: DeckTab;
  /** Deal-breakers apply (the viewer holds `profile.premium_sections`). */
  dealbreakers?: boolean;
  /** Before the list is cached (the target still in it). */
  setup?: (pair: Pair) => Promise<unknown>;
  /** Meets the rule for the target only. */
  apply: (pair: Pair) => Promise<unknown>;
}

describe.skipIf(!ready)('cached deck pages recheck the exclusion rules (P-1155)', () => {
  let database: Database;
  let owner: postgres.Sql;
  const run = randomUUID().slice(0, 8);
  const users: string[] = [];
  const cities: number[] = [];
  const SET = `test_${run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}_recheck`;

  beforeAll(async () => {
    database = createDatabase({
      url: urls.member ?? '',
      surface: 'member',
      appEnv: 'local',
      max: 2,
    });
    owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
    // The international tab needs another live market (rule 17).
    const [city] = await owner<{ id: number }[]>`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone, market_status)
      VALUES ('GH', ${`Recheck ${run}`}, ${`recheck-${run}`},
              ST_SetSRID(ST_MakePoint(-0.2, 5.6), 4326)::geography, 'Africa/Accra', 'live')
      RETURNING id`;
    cities.push(Number(city!.id));
    await owner`INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
                VALUES (${SET}, 'test.recheck', NULL, true)`;
    await owner`INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
                VALUES (${SET}, 'yes', 'test.yes', 1, false)`;
  });

  afterAll(async () => {
    if (users.length > 0)
      await owner`DELETE FROM users WHERE id = ANY(${`{${users.join(',')}}`}::uuid[])`;
    if (cities.length > 0)
      await owner`DELETE FROM cities WHERE id = ANY(${`{${cities.join(',')}}`}::int[])`;
    await owner`DELETE FROM option_sets WHERE key = ${SET}`;
    await owner.end();
    await database.close();
  });

  /** A member who passes every rule towards the others of the case, `km` from its spot. */
  const member = async (spot: { lon: number; lat: number }, km: number, country: string) => {
    const id = randomUUID();
    users.push(id);
    await owner`INSERT INTO users (id, email, first_name, status, last_active_at, is_verified,
                                   verified_at, country, role)
                VALUES (${id}, ${`recheck-${run}-${id.slice(0, 8)}@example.test`}, 'Test', 'active',
                        now(), true, now(), ${country}, 'SUPER')`;
    await owner`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            location, country)
      VALUES (${id}, ${`Recheck${'abcdefghijklmnop'[users.length % 16]}`},
              current_date - interval '30 years', 'woman', 'women', 'long_term',
              ${`SRID=4326;POINT(${spot.lon} ${spot.lat + km * 0.009})`}::geography, ${country})`;
    await owner`
      INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                       intentions, verified_only, active_this_week)
      VALUES (${id}, 'women', 18, 45, 25, '{long_term}', true, true)`;
    return id;
  };

  const pairOf = async (tab: DeckTab): Promise<Pair> => {
    const spot = { lon: -170 + Math.random() * 340, lat: -55 - Math.random() * 5 };
    const international = tab === 'international';
    const viewer = await member(spot, 0, 'NG');
    const target = await member(spot, 0.5, international ? 'GH' : 'NG');
    const control = await member(spot, 0.5, international ? 'GH' : 'NG');
    if (international)
      await owner`INSERT INTO international_countries (user_id, country) VALUES (${viewer}, 'GH')`;
    return { viewer, target, control };
  };

  const source = (dealbreakers: boolean) =>
    postgresCandidateSource(database, { dealbreakers: () => Promise.resolve(dealbreakers) });

  /** The function's list for the viewer, cut to the case's two members. */
  const listed = async (pair: Pair, tab: DeckTab, dealbreakers: boolean) =>
    (await source(dealbreakers).candidates(pair.viewer, tab, 50)).filter(
      (c) => c.userId === pair.target || c.userId === pair.control,
    );

  /** The deck over a cached list it never rebuilds (rebuilt in the last minute). */
  const deckOver = (cached: DeckCandidate[], dealbreakers: boolean) => {
    const store = new Map<string, DeckCandidate[]>();
    const cache: DeckCache = {
      get: (_m, tab) => Promise.resolve(store.get(tab) ?? null),
      set: (_m, tab, list) => (store.set(tab, [...list]), Promise.resolve()),
      rebuiltRecently: () => Promise.resolve(true),
      markRebuilt: () => Promise.resolve(),
    };
    for (const tab of ['for_you', 'international'] as const) store.set(tab, cached);
    const served = new Set<string>();
    return createDeck({
      candidates: {
        candidates: () => Promise.reject(new Error('the cached list is served, not rebuilt')),
      },
      cache,
      served: {
        has: (_m, target) => Promise.resolve(served.has(target)),
        add: (_m, targets) => (targets.forEach((t) => served.add(t)), Promise.resolve()),
      },
      reader: postgresDeckReader(
        database,
        () => Promise.resolve('2026-12-27'),
        () => Promise.resolve(dealbreakers),
      ),
      consent: {
        sensitiveSets: () => Promise.resolve(new Map()),
        hasConsent: () => Promise.resolve(false),
      },
      signer: { sign: () => Promise.resolve(null) },
      presence: { present: () => Promise.resolve(new Set<string>()) },
      restriction: { restrictedFrom: () => Promise.resolve(false) },
      entitlements: { international: () => Promise.resolve(true) },
      quota: {
        remaining: () => Promise.resolve({ used: 0, limit: null, remaining: null }),
        outstanding: () => Promise.resolve(0),
        capProblem: () => Promise.resolve({}),
      },
    });
  };

  const served = async (pair: Pair, cached: DeckCandidate[], tab: DeckTab, dealbreakers: boolean) =>
    (
      (await deckOver(cached, dealbreakers).deck(pair.viewer, tab)) as {
        cards: { user_id: string }[];
      }
    ).cards
      .map((card) => card.user_id)
      .filter((id) => id === pair.target || id === pair.control);

  const set = (table: 'users' | 'profiles' | 'partner_preferences', id: string, change: string) =>
    owner.unsafe(
      `UPDATE ${table} SET ${change} WHERE ${table === 'users' ? 'id' : 'user_id'} = $1`,
      [id],
    );

  const pageCases: Record<Exclude<DeckExclusion, ListRule>, Case[]> = {
    self: [],
    hidden: [
      {
        apply: (p) => set('profiles', p.target, "is_hidden = true, hidden_reason = 'member_break'"),
      },
    ],
    status: [
      { apply: (p) => set('users', p.target, "status = 'suspended'") },
      { apply: (p) => set('users', p.target, "status = 'banned'") },
    ],
    distance: [
      {
        apply: (p) =>
          owner`UPDATE profiles SET location = ST_Project(location, 40000, 0)::geography
                 WHERE user_id = ${p.target}`,
      },
    ],
    countries: [
      { tab: 'international', apply: (p) => set('profiles', p.target, "country = 'KE'") },
    ],
    ageForViewer: [
      {
        apply: (p) => set('profiles', p.target, "birth_date = current_date - interval '50 years'"),
      },
    ],
    showMeViewer: [{ apply: (p) => set('profiles', p.target, "gender = 'man'") }],
    intentions: [{ apply: (p) => set('profiles', p.target, "intention = 'friends'") }],
    verifiedOnly: [
      {
        apply: (p) =>
          set('users', p.target, "is_verified = false, verified_at = NULL, role = 'BASIC'"),
      },
    ],
    activeThisWeek: [
      { apply: (p) => set('users', p.target, "last_active_at = now() - interval '8 days'") },
    ],
    blockedByViewer: [
      {
        apply: (p) =>
          owner`INSERT INTO blocks (blocker_id, blocked_id, surface)
                VALUES (${p.viewer}, ${p.target}, 'spec_profile')`,
      },
    ],
    blockedByCandidate: [
      {
        apply: (p) =>
          owner`INSERT INTO blocks (blocker_id, blocked_id, surface)
                VALUES (${p.target}, ${p.viewer}, 'spec_profile')`,
      },
    ],
    hiddenByViewer: [
      {
        apply: (p) =>
          owner`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${p.viewer}, ${p.target})`,
      },
    ],
    cooldownViewer: [
      {
        apply: (p) =>
          owner`INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
                VALUES (${p.viewer}, ${p.target}, 'pass', now() + interval '30 days')`,
      },
    ],
    reactions: [
      {
        apply: (p) =>
          owner`INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
                VALUES (${p.viewer}, ${p.target}, 'like', ${randomUUID()})`,
      },
      {
        apply: (p) =>
          owner`INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id)
                VALUES (${p.viewer}, ${p.target}, 'somewhat', ${randomUUID()})`,
      },
      {
        apply: (p) =>
          owner`INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, pass_count)
                VALUES (${p.viewer}, ${p.target}, 'pass', ${randomUUID()}, 2)`,
      },
    ],
    incognito: [{ apply: (p) => set('profiles', p.target, 'incognito = true') }],
    restriction: [
      {
        apply: (p) =>
          owner`INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at)
                VALUES (${p.target}, 'restricted', '{discovery}', 'moderator', 'test',
                        now() - interval '1 minute')`,
      },
    ],
    dealbreakers: [
      {
        dealbreakers: true,
        setup: async (p) => {
          await owner`INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
                      VALUES (${p.viewer}, ${SET}, true)`;
          await owner`INSERT INTO partner_preference_options (user_id, option_id, set_key)
                      SELECT ${p.viewer}, id, set_key FROM options WHERE set_key = ${SET}`;
          for (const id of [p.target, p.control])
            await owner`INSERT INTO profile_answers (user_id, option_id, set_key)
                        SELECT ${id}, id, set_key FROM options WHERE set_key = ${SET}`;
        },
        apply: (p) => owner`DELETE FROM profile_answers WHERE user_id = ${p.target}`,
      },
    ],
  };

  type ListRule = {
    [K in DeckExclusion]: (typeof DECK_EXCLUSIONS)[K] extends 'list' ? K : never;
  }[DeckExclusion];

  /** Applied when the list is built: proved on the function. */
  const listCases: Record<ListRule, Case['apply']> = {
    ageForCandidate: (p) => set('partner_preferences', p.target, 'age_min = 40'),
    showMeCandidate: (p) => set('partner_preferences', p.target, "show_me = 'men'"),
    cooldownCandidate: (p) =>
      owner`INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
            VALUES (${p.target}, ${p.viewer}, 'pass', now() + interval '30 days')`,
  };

  test('discovery_candidates() is the definition DECK_EXCLUSIONS was reviewed against', async () => {
    const [row] = await owner<{ md5: string }[]>`
      SELECT md5(pg_get_functiondef('discovery_candidates(uuid, text, integer, boolean)'::regprocedure)) AS md5`;
    expect({
      md5: row!.md5,
      note: 'discovery_candidates() changed: review DECK_EXCLUSIONS and deckRecheck, then re-pin',
    }).toEqual({
      md5: DISCOVERY_CANDIDATES_MD5,
      note: 'discovery_candidates() changed: review DECK_EXCLUSIONS and deckRecheck, then re-pin',
    });
  });

  test('every page rule has a case; every list rule is listed', () => {
    for (const [rule, where] of Object.entries(DECK_EXCLUSIONS)) {
      if (where === 'list') expect(Object.keys(listCases)).toContain(rule);
      else expect(Object.keys(pageCases)).toContain(rule);
    }
  });

  const ruleCases = Object.entries(pageCases).flatMap(([rule, cases]) =>
    cases.map((c, i) => [`${rule}${cases.length > 1 ? ` (${i + 1})` : ''}`, c] as const),
  );

  test.each(ruleCases)(
    '%s: met after the list was cached, the member is not served; the control is',
    async (_name, c) => {
      const tab = c.tab ?? 'for_you';
      const dealbreakers = c.dealbreakers ?? false;
      const pair = await pairOf(tab);
      await c.setup?.(pair);
      const cached = await listed(pair, tab, dealbreakers);
      // The case starts with both members in the function's list.
      expect(cached.map((x) => x.userId).sort()).toEqual([pair.target, pair.control].sort());
      await c.apply(pair);
      // The rule is the function's: a list built now leaves the member out.
      expect((await listed(pair, tab, dealbreakers)).map((x) => x.userId)).toEqual([pair.control]);
      // The cached page drops the member and serves the control.
      expect(await served(pair, cached, tab, dealbreakers)).toEqual([pair.control]);
    },
  );

  test('self: the viewer’s own id in a cached list is never a card', async () => {
    const pair = await pairOf('for_you');
    const cached = await listed(pair, 'for_you', false);
    const self = { ...cached[0]!, userId: pair.viewer };
    const cards = (
      (await deckOver([self, ...cached], false).deck(pair.viewer, 'for_you')) as {
        cards: { user_id: string }[];
      }
    ).cards.map((card) => card.user_id);
    expect(cards).not.toContain(pair.viewer);
    expect(cards.sort()).toEqual([pair.target, pair.control].sort());
  });

  test.each(Object.entries(listCases))(
    '%s: applied when the list is built',
    async (_name, apply) => {
      const pair = await pairOf('for_you');
      expect((await listed(pair, 'for_you', false)).map((x) => x.userId).sort()).toEqual(
        [pair.target, pair.control].sort(),
      );
      await apply(pair);
      expect((await listed(pair, 'for_you', false)).map((x) => x.userId)).toEqual([pair.control]);
    },
  );
});
