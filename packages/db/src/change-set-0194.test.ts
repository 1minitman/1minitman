import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0194_discovery_candidates.sql and its roles.sql grant (MOD-07-API-02 part b,
// P-0621, TRX-404) on a real database: discovery_candidates() as the member API (app_api), its ACL,
// the 0007 actor guard, the tab refusal, the limit clamp, the card-safe columns, every exclusion of
// rule 12 (each with a candidate that differs from an included one by that fact alone), rule 13's
// order on coarse facts, and account_restriction_live(). Members are written as the worker
// (BYPASSRLS) at a random spot in the Southern Ocean, so other runs' members are never within the
// viewer's distance; the international tab can meet other rows, so it is checked by membership.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  admin: process.env.ADMIN_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const connect = (url: string | undefined) => postgres(url ?? '', { max: 1, onnotice: () => {} });
const api = connect(urls.api);
const worker = connect(urls.worker);
const owner = connect(urls.migration);

type Tx = postgres.TransactionSql;
const made: string[] = [];
const SET = `test_${randomUUID()
  .slice(0, 8)
  .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}_deal`;

class Rollback extends Error {}
const asMember = async <T>(memberId: string, run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await api
    .begin(async (tx) => {
      await tx`SELECT set_config('app.user_id', ${memberId}, true)`;
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

const refusal = async (run: () => PromiseLike<unknown>): Promise<string> => {
  try {
    await run();
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
};

interface Row {
  rank: number;
  user_id: string;
  spotlight: boolean;
  shared_specs: string[];
  last_active: string;
  distance_band: string | null;
}

const candidates = (viewer: string, tab = 'for_you', limit = 50, dealbreakers = false) =>
  asMember(viewer, (tx) =>
    tx<
      Row[]
    >`SELECT * FROM discovery_candidates(${viewer}, ${tab}, ${limit}, ${dealbreakers})`.then(
      (rows) => [...rows],
    ),
  );
const ids = async (viewer: string, tab = 'for_you', dealbreakers = false) =>
  (await candidates(viewer, tab, 50, dealbreakers)).map((row) => row.user_id);

// A random spot far south, where no other test puts anyone; ~0.009° of latitude is 1 km.
const LAT = -55 - Math.random() * 5;
const LON = -170 + Math.random() * 340;
const near = (km: number) => ({ lat: LAT + km * 0.009, lon: LON });

interface Person {
  gender?: 'man' | 'woman';
  interestedIn?: 'men' | 'women' | 'both';
  intention?: string;
  age?: number;
  km?: number | null;
  country?: string;
  hidden?: boolean;
  status?: string;
  verified?: boolean;
  activeDaysAgo?: number | null;
  incognito?: boolean;
  showDistance?: boolean;
  /** P-1034: Incognito applies only to a role holding discovery.incognito (SUPER, Gold). */
  role?: string;
  prefs?: {
    showMe?: string;
    ageMin?: number;
    ageMax?: number;
    maxKm?: number;
    intentions?: string[];
  };
}

let serial = 0;
const person = async (p: Person = {}): Promise<string> => {
  serial += 1;
  // A paid role is verified (the users CHECK).
  const verified = p.verified ?? ['ACTIVE', 'CLASSIC', 'SUPER'].includes(p.role ?? '');
  const active = p.activeDaysAgo === undefined ? 0 : p.activeDaysAgo;
  const [row] = await worker<{ id: string }[]>`
    INSERT INTO users (email, first_name, role, status, is_verified, verified_at, last_active_at)
    VALUES (${`p0621-${randomUUID()}@example.test`}, 'Synthetic', ${p.role ?? 'BASIC'}::member_role_t, 'active', ${verified},
            ${verified ? new Date() : null},
            ${active === null ? null : sql_days(active)})
    RETURNING id`;
  const id = row!.id;
  made.push(id);
  const at = p.km === null ? null : near(p.km ?? 1);
  const nick = `Deck ${'abcdefghijklmnopqrstuvwxyz'[serial % 26]}${'abcdefghijklmnopqrstuvwxyz'[Math.floor(serial / 26) % 26]}`;
  await worker`
    INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location,
                          country, is_hidden, incognito, show_distance)
    VALUES (${id}, ${nick}, current_date - make_interval(years => ${p.age ?? 30}) - interval '10 days',
            ${p.gender ?? 'man'}::gender_t, ${p.interestedIn ?? 'women'}::interest_t,
            ${p.intention ?? 'long_term'}::intention_t,
            ${at === null ? null : `SRID=4326;POINT(${at.lon} ${at.lat})`}::geography,
            ${p.country ?? 'NG'}, ${p.hidden ?? false}, ${p.incognito ?? false},
            ${p.showDistance ?? true})`;
  if (p.prefs) {
    await worker`
      INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km, intentions,
                                       active_this_week)
      VALUES (${id}, ${p.prefs.showMe ?? 'both'}::interest_t, ${p.prefs.ageMin ?? 18},
              ${p.prefs.ageMax ?? 99}, ${p.prefs.maxKm ?? 500},
              ${`{${(p.prefs.intentions ?? ['long_term', 'long_open_short', 'short_term', 'friends', 'figuring_out']).join(',')}}`}::intention_t[],
              false)`;
  }
  if (p.status) {
    // A pending deletion carries its date (users' CHECK).
    await worker`
      UPDATE users SET status = ${p.status}::account_status_t,
             deletion_scheduled_for = CASE WHEN ${p.status} = 'deletion_pending'
                                           THEN now() + interval '14 days' END
       WHERE id = ${id}`;
  }
  return id;
};
/** A timestamp `days` ago, as an ISO string. */
function sql_days(days: number) {
  return new Date(Date.now() - days * 86_400_000 - 60_000);
}

// The viewer: a woman of 30 looking for men of 25-40 within 10 km, long term.
let v: string;
let ok: string; // included: matches every rule
const out: Record<string, string> = {};
const kept: Record<string, string> = {};

beforeAll(async () => {
  if (!ready) return;
  v = await person({
    gender: 'woman',
    interestedIn: 'men',
    km: 0,
    prefs: { showMe: 'men', ageMin: 25, ageMax: 40, maxKm: 10, intentions: ['long_term'] },
  });
  ok = await person();
  out.hidden = await person({ hidden: true });
  out.suspended = await person({ status: 'suspended' });
  out.onboarding = await person({ status: 'onboarding' });
  out.deleting = await person({ status: 'deletion_pending' });
  out.far = await person({ km: 20 });
  out.noPoint = await person({ km: null });
  out.young = await person({ age: 22 });
  out.old = await person({ age: 45 });
  out.woman = await person({ gender: 'woman', interestedIn: 'men' });
  out.theirAge = await person({ prefs: { ageMin: 18, ageMax: 25 } });
  out.theirInterest = await person({ interestedIn: 'men' });
  out.theirPrefInterest = await person({ prefs: { showMe: 'men' } });
  out.intention = await person({ intention: 'short_term' });
  out.blockedByViewer = await person();
  out.blockedViewer = await person();
  kept.unblocked = await person();
  out.hiddenByViewer = await person();
  out.cooldownMine = await person();
  out.cooldownTheirs = await person();
  kept.cooldownOver = await person();
  out.liked = await person();
  out.somewhat = await person();
  kept.likeUndone = await person();
  out.passedTwice = await person();
  kept.passedOnce = await person();
  out.incognito = await person({ incognito: true, role: 'SUPER' });
  kept.incognitoLiked = await person({ incognito: true, role: 'SUPER' });
  // P-1034 (TRX-810): Incognito stored but no longer Gold (a lapse): kept, the choice not applied.
  kept.incognitoLapsed = await person({ incognito: true, role: 'CLASSIC' });
  out.restricted = await person();
  kept.restrictionLifted = await person();
  kept.restrictionOtherScope = await person();
  kept.restrictionEnded = await person();

  await worker`
    INSERT INTO blocks (blocker_id, blocked_id, surface)
    VALUES (${v}, ${out.blockedByViewer!}, 'spec_profile'), (${out.blockedViewer!}, ${v}, 'spec_profile'),
           (${v}, ${kept.unblocked!}, 'spec_profile')`;
  await worker`
    UPDATE blocks SET unblocked_at = now(), unblock_via = 'blocked_list'
     WHERE blocker_id = ${v} AND blocked_id = ${kept.unblocked!}`;
  await worker`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${v}, ${out.hiddenByViewer!})`;
  await worker`
    INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
    VALUES (${v}, ${out.cooldownMine!}, 'pass', now() + interval '1 day'),
           (${out.cooldownTheirs!}, ${v}, 'unmatched', now() + interval '1 day'),
           (${v}, ${kept.cooldownOver!}, 'pass', now() - interval '1 minute')`;
  const react = (actor: string, target: string, kind: string, passCount = 0, undone = false) =>
    worker`
      INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, pass_count, undone_at, undone_via)
      VALUES (${actor}, ${target}, ${kind}::reaction_t, ${randomUUID()}, ${passCount},
              ${undone ? new Date() : null}, ${undone ? 'undo_toast' : null})`;
  await react(v, out.liked!, 'like');
  await react(v, out.somewhat!, 'somewhat');
  await react(v, kept.likeUndone!, 'like', 0, true);
  await react(v, out.passedTwice!, 'pass', 2);
  await react(v, kept.passedOnce!, 'pass', 1);
  await react(kept.incognitoLiked!, v, 'like');
  await react(out.incognito!, v, 'like', 0, true);
  await owner`
    INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at, ends_at, lifted_at)
    VALUES (${out.restricted!}, 'restricted', '{discovery}', 'moderator', 'test', now() - interval '1 hour', NULL, NULL),
           (${kept.restrictionLifted!}, 'restricted', '{discovery}', 'moderator', 'test', now() - interval '1 hour', NULL, now()),
           (${kept.restrictionOtherScope!}, 'restricted', '{group_posts}', 'moderator', 'test', now() - interval '1 hour', NULL, NULL),
           (${kept.restrictionEnded!}, 'restricted', '{discovery}', 'moderator', 'test', now() - interval '2 hours', now() - interval '1 hour', NULL)`;
}, 180_000);

afterAll(async () => {
  if (ready && made.length > 0) {
    await owner`DELETE FROM account_restrictions WHERE user_id = ANY(${made})`;
    await owner`DELETE FROM spotlight_rotations WHERE user_id = ANY(${made})`;
    await owner`DELETE FROM partner_preference_options WHERE user_id = ANY(${made})`;
    await owner`DELETE FROM partner_preference_sections WHERE user_id = ANY(${made})`;
    await owner`DELETE FROM profile_answers WHERE user_id = ANY(${made})`;
    await worker`UPDATE users SET status = 'onboarding', deletion_scheduled_for = NULL WHERE id = ANY(${made})`;
    for (const id of made) await worker`SELECT purge_onboarding_user(${id})`;
  }
  if (ready) await owner`DELETE FROM option_sets WHERE key LIKE ${`${SET}%`}`;
  await Promise.all([api.end(), worker.end(), owner.end()]);
}, 180_000);

describe.skipIf(!ready)('0194 · discovery_candidates()', () => {
  test('one definer with a pinned search_path, card-safe columns only, executable by the member API and the worker only', async () => {
    const found = await owner<
      {
        name: string;
        definer: boolean;
        config: string[];
        result: string;
        grantees: string[];
        publicRole: boolean;
      }[]
    >`
      SELECT p.proname AS name, p.prosecdef AS definer, p.proconfig AS config,
             pg_get_function_result(p.oid) AS result,
             ARRAY(SELECT r.rolname::text FROM aclexplode(p.proacl) e JOIN pg_roles r ON r.oid = e.grantee
                    WHERE e.privilege_type = 'EXECUTE' AND r.rolname LIKE 'app\\_%'
                    ORDER BY r.rolname) AS grantees,
             EXISTS (SELECT 1 FROM aclexplode(p.proacl) e WHERE e.grantee = 0) AS "publicRole"
        FROM pg_proc p
       WHERE p.proname IN ('discovery_candidates', 'account_restriction_live')
         AND p.pronamespace = 'public'::regnamespace
       ORDER BY p.proname`;
    expect([...found]).toEqual([
      {
        name: 'account_restriction_live',
        definer: false,
        config: ['search_path=public, pg_temp'],
        result: 'boolean',
        grantees: [],
        publicRole: false,
      },
      {
        name: 'discovery_candidates',
        definer: true,
        config: ['search_path=public, pg_temp'],
        result:
          'TABLE(rank integer, user_id uuid, spotlight boolean, shared_specs text[], last_active text, distance_band text)',
        // app_worker since 0195: feed.refill rebuilds the cached lists (P-0622).
        grantees: ['app_api', 'app_worker'],
        publicRole: false,
      },
    ]);
    // Every row carries exactly the card-safe columns, nothing else.
    const rows = await candidates(v);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(
        ['distance_band', 'last_active', 'rank', 'shared_specs', 'spotlight', 'user_id'].sort(),
      );
    }
  });

  test('the 0007 guard itself: as A’s session (app_api), asking for B is refused even when B has no candidates; A for A is not', async () => {
    // B sits far from everyone with a 1 km distance, so the query reaches no candidate and no
    // nested definer (shared_spec_keys, dealbreaker_match_count) whose own guard would refuse first:
    // only discovery_candidates()'s guard can refuse this call.
    const a = await person({
      gender: 'woman',
      interestedIn: 'men',
      km: 400,
      prefs: { showMe: 'men', maxKm: 1 },
    });
    const b = await person({
      gender: 'woman',
      interestedIn: 'men',
      km: 800,
      prefs: { showMe: 'men', maxKm: 1 },
    });
    const forB = await asMember(a, (tx) =>
      refusal(() => tx`SELECT * FROM discovery_candidates(${b}, 'for_you', 50, false)`),
    );
    const forSelf = await asMember(a, (tx) =>
      refusal(() => tx`SELECT * FROM discovery_candidates(${a}, 'for_you', 50, false)`),
    );
    expect({ forB, forSelf }).toEqual({ forB: '42501', forSelf: 'ok' });
    expect(await candidates(b)).toEqual([]);
  });

  test('another member’s candidates and a call with no member context are refused', async () => {
    const mismatch = await asMember(ok, (tx) =>
      refusal(() => tx`SELECT * FROM discovery_candidates(${v}, 'for_you', 50, false)`),
    );
    const noContext = await refusal(
      () => api`SELECT * FROM discovery_candidates(${v}, 'for_you', 50, false)`,
    );
    const direct = await refusal(() => api`SELECT account_restriction_live(${v}, 'discovery')`);
    expect({ mismatch, noContext, direct }).toEqual({
      mismatch: '42501',
      noContext: '42501',
      direct: '42501',
    });
  });

  test('nearby and new have no rule yet (GAP-MOD07-32/33) and are refused; for_you is not', async () => {
    const tabs: Record<string, string> = {};
    for (const tab of ['nearby', 'new', 'spotlight', 'for_you']) {
      tabs[tab] = await asMember(v, (tx) =>
        refusal(() => tx`SELECT * FROM discovery_candidates(${v}, ${tab}, 50, false)`),
      );
    }
    expect(tabs).toEqual({ nearby: '22023', new: '22023', spotlight: '22023', for_you: 'ok' });
  });

  test('every rule 12 exclusion removes its candidate, and its near twin stays', async () => {
    const found = new Set(await ids(v));
    expect(found.has(ok)).toBe(true);
    expect(found.has(v)).toBe(false);
    const excluded = Object.fromEntries(
      Object.entries(out).map(([key, id]) => [key, found.has(id)]),
    );
    expect(excluded).toEqual(Object.fromEntries(Object.keys(out).map((key) => [key, false])));
    const included = Object.fromEntries(
      Object.entries(kept).map(([key, id]) => [key, found.has(id)]),
    );
    expect(included).toEqual(Object.fromEntries(Object.keys(kept).map((key) => [key, true])));
  });

  test('verified_only and active_this_week apply only when the viewer sets them', async () => {
    const unverified = ok;
    const verified = await person({ verified: true });
    const idle = await person({ activeDaysAgo: 10 });
    const never = await person({ activeDaysAgo: null });
    const before = new Set(await ids(v));
    expect([
      before.has(unverified),
      before.has(verified),
      before.has(idle),
      before.has(never),
    ]).toEqual([true, true, true, true]);
    await worker`UPDATE partner_preferences SET verified_only = true WHERE user_id = ${v}`;
    const onlyVerified = new Set(await ids(v));
    await worker`UPDATE partner_preferences SET verified_only = false, active_this_week = true WHERE user_id = ${v}`;
    const onlyActive = new Set(await ids(v));
    await worker`UPDATE partner_preferences SET active_this_week = false WHERE user_id = ${v}`;
    expect([onlyVerified.has(unverified), onlyVerified.has(verified)]).toEqual([false, true]);
    expect([onlyActive.has(unverified), onlyActive.has(idle), onlyActive.has(never)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  test('the viewer’s own show_me: a woman who wants women is left out for a viewer who wants men, and kept for one who wants both', async () => {
    // Her own preference admits the viewer (a woman), so only the viewer's show_me can exclude her.
    const herself = await person({ gender: 'woman', interestedIn: 'women' });
    const wantsBoth = await person({
      gender: 'woman',
      interestedIn: 'both',
      km: 0,
      prefs: { showMe: 'both', ageMin: 25, ageMax: 40, maxKm: 10, intentions: ['long_term'] },
    });
    expect((await ids(v)).includes(herself)).toBe(false);
    expect((await ids(wantsBoth)).includes(herself)).toBe(true);
  });

  test('a missing preferences row is no filter on that side', async () => {
    // The viewer has no row: any age 18-99, show_me from interested_in (men), any intention.
    const open = await person({ gender: 'woman', interestedIn: 'men', km: 0 });
    const older = await person({ age: 60, intention: 'friends' });
    const found = new Set(await ids(open));
    expect([found.has(ok), found.has(older), found.has(out.woman!)]).toEqual([true, true, false]);
  });

  test('deal-breakers apply only with the flag, through dealbreaker_match_count()', async () => {
    await owner`
      INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
      VALUES (${SET}, 'test.deal', NULL, true)`;
    await owner`
      INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
      VALUES (${SET}, 'yes', 'test.yes', 1, false), (${SET}, 'no', 'test.no', 2, false)`;
    const meets = await person();
    const misses = await person();
    await worker`
      INSERT INTO profile_answers (user_id, option_id, set_key)
      SELECT u, id, set_key FROM options, unnest(${`{${meets},${v}}`}::uuid[]) u WHERE set_key = ${SET} AND key = 'yes'`;
    await worker`
      INSERT INTO profile_answers (user_id, option_id, set_key)
      SELECT ${misses}, id, set_key FROM options WHERE set_key = ${SET} AND key = 'no'`;
    await worker`
      INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker) VALUES (${v}, ${SET}, true)`;
    await worker`
      INSERT INTO partner_preference_options (user_id, option_id, set_key)
      SELECT ${v}, id, set_key FROM options WHERE set_key = ${SET} AND key = 'yes'`;
    const without = new Set(await ids(v, 'for_you', false));
    const withFlag = new Set(await ids(v, 'for_you', true));
    await worker`DELETE FROM partner_preference_sections WHERE user_id = ${v}`;
    expect([without.has(meets), without.has(misses)]).toEqual([true, true]);
    expect([withFlag.has(meets), withFlag.has(misses)]).toEqual([true, false]);
    // A shared answer in a shown set comes back as a shared key, from shared_spec_keys().
    const row = (await candidates(v)).find((r) => r.user_id === meets);
    expect(row!.shared_specs).toEqual([`${SET}:yes`]);
  });

  test('shared specs equal shared_spec_keys() for every candidate: shown, unshown, consent-gated and prefer-not-to-say answers', async () => {
    const shown = `${SET}_sh`;
    const unshown = `${SET}_un`;
    const gated = `${SET}_ga`;
    // Consent-gated yet shown on the profile: only needs_consent keeps it off a card.
    const gatedShown = `${SET}_gs`;
    await owner`
      INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
      VALUES (${shown}, 'test.shown', NULL, true), (${unshown}, 'test.unshown', NULL, false),
             (${gated}, 'test.gated', 'faith', false), (${gatedShown}, 'test.gatedshown', 'faith', true)`;
    await owner`
      INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
      VALUES (${shown}, 'b', 'test.b', 1, false), (${shown}, 'a', 'test.a', 2, false),
             (${shown}, 'pnts', 'test.pnts', 9, true), (${unshown}, 'x', 'test.x', 1, false),
             (${gated}, 'g', 'test.g', 1, false), (${gatedShown}, 'h', 'test.h', 1, false)`;
    const answer = async (user: string, set: string, keys: string[]) => {
      await worker`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        SELECT ${user}, id, set_key FROM options
         WHERE set_key = ${set} AND key = ANY(${`{${keys.join(',')}}`}::text[])`;
    };
    const viewer = await person({
      gender: 'woman',
      interestedIn: 'men',
      km: 0,
      prefs: { showMe: 'men', ageMin: 25, ageMax: 40, maxKm: 10, intentions: ['long_term'] },
    });
    await answer(viewer, shown, ['a', 'b', 'pnts']);
    await answer(viewer, unshown, ['x']);
    await answer(viewer, gated, ['g']);
    await answer(viewer, gatedShown, ['h']);
    const both = await person();
    await answer(both, shown, ['a', 'b', 'pnts']);
    await answer(both, unshown, ['x']);
    await answer(both, gated, ['g']);
    await answer(both, gatedShown, ['h']);
    const one = await person();
    await answer(one, shown, ['b']);
    const none = await person();
    await answer(none, unshown, ['x']);
    // Both members hold the gated answers and both consent to faith now: a card still never shows
    // a consent-gated set (TRX-306: only on a live match, which the deck never names).
    for (const member of [viewer, both]) {
      await worker`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${member}, 'faith', 'granted'::consent_action_t, '1.0', 'P0634')`;
    }
    const rows = new Map((await candidates(viewer)).map((row) => [row.user_id, row.shared_specs]));
    const direct = async (target: string) =>
      asMember(viewer, async (tx) => {
        const [row] = await tx<
          { keys: string[] }[]
        >`SELECT shared_spec_keys(${viewer}, ${target}) AS keys`;
        return row!.keys;
      });
    const pairs = [];
    for (const id of [both, one, none, ok]) pairs.push([rows.get(id), await direct(id)]);
    for (const [fromQuery, fromFunction] of pairs) expect(fromQuery).toEqual(fromFunction);
    // And what they are: the shown set only, in the catalogue's sort order (b sorts before a),
    // never prefer-not-to-say, an unshown set, or a set that needs consent, shown or not.
    expect(rows.get(both)).toEqual([`${shown}:b`, `${shown}:a`]);
    expect(rows.get(one)).toEqual([`${shown}:b`]);
    expect(rows.get(none)).toEqual([]);
    await owner`DELETE FROM profile_answers WHERE set_key IN (${shown}, ${unshown}, ${gated}, ${gatedShown})`;
    await owner`DELETE FROM option_sets WHERE key IN (${shown}, ${unshown}, ${gated}, ${gatedShown})`;
  });

  test('international: only the viewer’s chosen countries, never their own distance', async () => {
    const abroad = await person({ country: 'KE', km: 3000 });
    const home = await person({ km: 3000 });
    await worker`INSERT INTO international_countries (user_id, country) VALUES (${v}, 'KE')`;
    const found = new Set(await ids(v, 'international'));
    await worker`DELETE FROM international_countries WHERE user_id = ${v}`;
    const none = new Set(await ids(v, 'international'));
    expect([found.has(abroad), found.has(home), found.has(ok)]).toEqual([true, false, false]);
    expect(none.has(abroad)).toBe(false);
  });

  // Migration 0265 (P-0940, TRX-715): the international tab never offers the viewer's current
  // home country (users.country), even one saved before the viewer's country changed.
  test('0265 · international: never the viewer’s own country, even when saved before it changed', async () => {
    const abroad = await person({ country: 'KE', km: 3000 });
    // The viewer's own country is put back afterwards, for the tests that follow (review of #915).
    const [was] = await worker<{ country: string | null }[]>`
      SELECT country::text AS country FROM users WHERE id = ${v}`;
    await worker`INSERT INTO international_countries (user_id, country) VALUES (${v}, 'KE')`;
    await worker`UPDATE users SET country = 'KE' WHERE id = ${v}`;
    const athome = new Set(await ids(v, 'international'));
    await worker`UPDATE users SET country = NULL WHERE id = ${v}`;
    const unset = new Set(await ids(v, 'international'));
    await worker`DELETE FROM international_countries WHERE user_id = ${v}`;
    await worker`UPDATE users SET country = ${was!.country} WHERE id = ${v}`;
    expect([athome.has(abroad), unset.has(abroad)]).toEqual([false, true]);
  });

  test('coarse facts only: last-active buckets and distance bands, none for a hidden distance', async () => {
    const today = await person({ km: 3, activeDaysAgo: 0 });
    const week = await person({ km: 7, activeDaysAgo: 3 });
    const older = await person({ km: 0.5, activeDaysAgo: 30 });
    const hiddenDistance = await person({ km: 3, showDistance: false });
    const rows = new Map((await candidates(v)).map((row) => [row.user_id, row]));
    expect(
      [today, week, older, hiddenDistance].map((id) => [
        rows.get(id)!.last_active,
        rows.get(id)!.distance_band,
      ]),
    ).toEqual([
      ['today', '5'],
      ['this_week', '10'],
      ['older', '2'],
      ['today', null],
    ]);
  });

  test('rule 13 order: Spotlight, shared specs, last-active bucket, band; finer facts never decide', async () => {
    const viewer = await person({
      gender: 'woman',
      interestedIn: 'men',
      km: 0,
      prefs: { showMe: 'men', maxKm: 4 },
    });
    // The run's other members share the spot, so the order is checked among these four only.
    const far = await person({ km: 3.5, activeDaysAgo: 0 }); // band 5
    const close = await person({ km: 0.2, activeDaysAgo: 0 }); // band 2
    const stale = await person({ km: 0.1, activeDaysAgo: 3 }); // this week
    const star = await person({ km: 3.9, activeDaysAgo: 30 }); // Spotlight, older, band 5
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    await owner`
      INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at, status)
      VALUES (${star}, ${monday.toISOString().slice(0, 10)}, 1, now() - interval '1 hour',
              now() + interval '1 hour', 'live')`;
    const rows = await candidates(viewer);
    const order = rows
      .map((row) => row.user_id)
      .filter((id) => [far, close, stale, star].includes(id));
    expect(order).toEqual([star, close, far, stale]);
    expect(rows.map((row) => row.rank)).toEqual(rows.map((_, i) => i + 1));
    expect(rows.find((row) => row.user_id === star)!.spotlight).toBe(true);
  });

  test('Spotlight: only a live turn inside its window; an ended, a future or a scheduled one is not', async () => {
    const monday = new Date();
    monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
    const week = monday.toISOString().slice(0, 10);
    const turn = async (status: string, startsHoursFromNow: number, endsHoursFromNow: number) => {
      const id = await person();
      await owner`
        INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at, status)
        VALUES (${id}, ${week}, 1, now() + make_interval(hours => ${startsHoursFromNow}),
                now() + make_interval(hours => ${endsHoursFromNow}), ${status})`;
      return id;
    };
    const live = await turn('live', -1, 1);
    const ended = await turn('live', -3, -1);
    const future = await turn('live', 1, 3);
    const scheduled = await turn('scheduled', -1, 1);
    const rows = new Map((await candidates(v)).map((row) => [row.user_id, row.spotlight]));
    expect([live, ended, future, scheduled].map((id) => rows.get(id))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  test('the limit is clamped to the deck’s 50 and never below 0', async () => {
    const viewer = await person({ gender: 'woman', interestedIn: 'men', km: 0 });
    const run = randomUUID().slice(0, 8);
    // Enough members for the clamp to bite, written in one statement.
    const extra = await worker<{ id: string }[]>`
      INSERT INTO users (email, first_name, role, status, last_active_at)
      SELECT 'p0621-' || ${run} || '-' || g || '@example.test', 'Synthetic', 'BASIC', 'active', now()
        FROM generate_series(1, 55) g
      RETURNING id`;
    made.push(...extra.map((row) => row.id));
    await worker`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention, location, country)
      SELECT u, 'Bulk ' || chr(97 + (n % 26)::int) || chr(97 + (n / 26)::int), current_date - interval '30 years',
             'man', 'women', 'long_term',
             ${`SRID=4326;POINT(${LON} ${LAT})`}::geography, 'NG'
        FROM unnest(${`{${extra.map((row) => row.id).join(',')}}`}::uuid[]) WITH ORDINALITY AS t(u, n)`;
    expect((await candidates(viewer, 'for_you', 500)).length).toBe(50);
    expect((await candidates(viewer, 'for_you', 3)).length).toBe(3);
    expect((await candidates(viewer, 'for_you', -1)).length).toBe(0);
  });

  test('account_restriction_live: not lifted, started, not ended, and the scope held', async () => {
    const live = async (id: string, scope = 'discovery') => {
      const [row] = await owner<
        { live: boolean }[]
      >`SELECT account_restriction_live(${id}, ${scope}) AS live`;
      return row!.live;
    };
    expect({
      restricted: await live(out.restricted!),
      lifted: await live(kept.restrictionLifted!),
      otherScope: await live(kept.restrictionOtherScope!),
      otherScopeAsked: await live(kept.restrictionOtherScope!, 'group_posts'),
      ended: await live(kept.restrictionEnded!),
      none: await live(ok),
    }).toEqual({
      restricted: true,
      lifted: false,
      otherScope: false,
      otherScopeAsked: true,
      ended: false,
      none: false,
    });
  });
});
