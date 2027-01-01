import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database, type Tx } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { ProblemError } from '../../platform/errors';
import { createPreferencesService, type PreferencesService } from './application/preferences';
import { DEFAULT_PREFERENCES, type PreferencesDocument } from './domain/preferences';
import { countMatches, postgresPreferencesStore } from './infrastructure/preferences-store';

// MOD-04-API-02 on PostgreSQL (P-0385; TRX-068, TRX-202, GAP-MOD04-09). Every candidate sits at a
// point unique to this run, and the option sets are this run's own, so rows other suites leave
// behind never change a count here.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
// Clean-up only: `consent_records` is append-only (as in member-setup.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const run = crypto.randomUUID().slice(0, 8);
/** Set keys allow letters and underscores only. */
const tag = run.replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!);
const SMOKING = `t_${tag}_smoking`;
const FAITH = `t_${tag}_faith`;
const DRINKING = `t_${tag}_drinking`;
const GENOTYPE = `t_${tag}_genotype`;
// A run-unique spot in the Southern Ocean: no seeded or other-suite profile is near it.
const LON = -170 + (parseInt(run.slice(0, 4), 16) % 3400) / 10;
/**
 * A birth date `years` and a half years before today, so an age never crosses a test's window as the
 * calendar moves (P-1389: a fixed 1927 birth date turned 100 on 1 Jan 2027 and left the 98–99 window).
 */
const bornAgo = (years: number) => {
  const at = new Date();
  at.setUTCFullYear(at.getUTCFullYear() - years);
  at.setUTCMonth(at.getUTCMonth() - 6);
  return at.toISOString().slice(0, 10);
};
const LAT0 = -60 - (parseInt(run.slice(4, 8), 16) % 100) / 10;

describe.skipIf(!memberUrl || !adminUrl || !ownerUrl)(
  'answers, preferences and the pool count on PostgreSQL (MOD-04-API-02)',
  () => {
    let database: Database;
    let admin: Database;
    let held: Record<string, unknown> = {};
    let service: PreferencesService;
    const entitlements = {
      resolve: () => Promise.resolve({ entitlements: held }),
    } as unknown as EntitlementResolver;

    beforeAll(async () => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      service = createPreferencesService({
        store: postgresPreferencesStore(database),
        entitlements,
      });
      await admin.db.execute(sql`
      INSERT INTO option_sets (key, label_key, needs_consent, multi_select, premium_only, can_be_dealbreaker)
      VALUES (${SMOKING}, 'test.smoking', NULL, false, false, true),
             (${FAITH}, 'test.faith', 'faith', false, false, false),
             (${DRINKING}, 'test.drinking', NULL, false, true, true),
             (${GENOTYPE}, 'test.genotype', 'genotype', false, false, true)`);
      await admin.db.execute(sql`
      INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
      VALUES (${SMOKING}, 'never', 'test.never', 1, false),
             (${SMOKING}, 'sometimes', 'test.sometimes', 2, false),
             (${SMOKING}, 'prefer_not_to_say', 'test.pnts', 9, true),
             (${FAITH}, 'christian', 'test.christian', 1, false),
             (${FAITH}, 'muslim', 'test.muslim', 2, false),
             (${DRINKING}, 'never', 'test.never', 1, false),
             (${GENOTYPE}, 'aa', 'test.aa', 1, false)`);
    });
    afterAll(async () => {
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records
                   WHERE user_id IN (SELECT id FROM users WHERE email LIKE ${`prefs.${run}.%`})`;
      });
      await owner.end();
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email LIKE ${`prefs.${run}.%`}`),
        adminUrl,
      );
      await admin.db.execute(sql`DELETE FROM cities WHERE name = ${`Test ${run}`}`);
      await admin.db.execute(
        sql`DELETE FROM option_sets WHERE key IN (${SMOKING}, ${FAITH}, ${DRINKING}, ${GENOTYPE})`,
      );
      await database.close();
      await admin.close();
    });

    let n = 0;
    /** Each seeker opens a new spot, half a degree (about 55 km) south of the last. */
    let LAT = LAT0;
    interface Person {
      gender?: 'man' | 'woman';
      interestedIn?: 'men' | 'women' | 'both';
      birthDate?: string;
      country?: string;
      /** Metres east of the run's spot; null for no point. */
      offsetM?: number | null;
      cityId?: number | null;
      verified?: boolean;
      lastActive?: 'now' | 'old';
      status?: 'active' | 'suspended';
      hidden?: boolean;
      incognito?: boolean;
      intention?: 'long_term' | 'friends';
    }
    const person = async (values: Person = {}) => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, is_verified,
                         verified_at, last_active_at)
      VALUES (${`prefs.${run}.${n}@example.test`}, 'Synthetic', 'Member', ${values.status ?? 'active'}::account_status_t,
              10, ${values.verified ?? false},
              ${values.verified ? sql`now()` : null},
              ${values.lastActive === 'old' ? sql`now() - interval '30 days'` : sql`now()`})
      RETURNING id::text AS id`);
      const id = row!.id;
      const offset = values.offsetM === undefined ? 0 : values.offsetM;
      // 1° of longitude at this latitude is about 111 km × cos(lat).
      const lon = LON + (offset ?? 0) / (111_320 * Math.cos((LAT * Math.PI) / 180));
      await admin.db.execute(sql`
      INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                            country, location, city_id, is_hidden, incognito)
      VALUES (${id}::uuid, ${`Syn${n}`}, ${values.birthDate ?? '1995-01-01'}::date,
              ${values.gender ?? 'woman'}::gender_t, ${values.interestedIn ?? 'men'}::interest_t,
              ${values.intention ?? 'long_term'}::intention_t, ${values.country ?? 'NG'},
              ${offset === null ? null : sql`ST_SetSRID(ST_MakePoint(${lon}, ${LAT}), 4326)::geography`},
              ${values.cityId ?? null}, ${values.hidden ?? false}, ${values.incognito ?? false})`);
      return id;
    };
    /** A man looking for women 18–45 within 25 km, at the run's spot. */
    const seeker = (values: Person = {}) => {
      LAT -= 0.5;
      return person({ gender: 'man', interestedIn: 'women', ...values });
    };
    const grantConsent = (id: string, kind: string, action = 'granted') =>
      admin.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code)
      VALUES (${id}::uuid, ${kind}::consent_kind_t, ${action}::consent_action_t, 'v1', 'P2')`);
    const block = (blocker: string, blocked: string) =>
      admin.db.execute(sql`
      INSERT INTO blocks (blocker_id, blocked_id, surface)
      VALUES (${blocker}::uuid, ${blocked}::uuid, 'spec_profile')`);
    const problemOf = async (promise: Promise<unknown>) => {
      try {
        await promise;
      } catch (error) {
        if (error instanceof ProblemError) return error;
        throw error;
      }
      throw new Error('expected a problem');
    };
    const prefs = (values: Partial<PreferencesDocument> = {}): PreferencesDocument => ({
      ...DEFAULT_PREFERENCES,
      ...values,
    });

    test('saveAnswers replaces the named sets, keeps the others and stores profile strength (TRX-069)', async () => {
      held = {};
      const id = await person();
      await grantConsent(id, 'faith');
      const first = await service.saveAnswers(id, { [SMOKING]: ['never'], [FAITH]: ['christian'] });
      expect(first.answers).toEqual({ [FAITH]: ['christian'], [SMOKING]: ['never'] });
      const second = await service.saveAnswers(id, { [SMOKING]: ['sometimes'] });
      expect(second.answers).toEqual({ [FAITH]: ['christian'], [SMOKING]: ['sometimes'] });
      const [row] = await admin.db.execute<{ profile_strength: number }>(sql`
      SELECT profile_strength FROM profiles WHERE user_id = ${id}::uuid`);
      expect(row!.profile_strength).toBe(second.profile_strength);
      expect((await service.saveAnswers(id, { [SMOKING]: [] })).answers).toEqual({
        [FAITH]: ['christian'],
      });
    });

    test('re-saving an unchanged set leaves its rows alone; a changed one is rewritten (TRX-306)', async () => {
      held = {};
      const id = await person();
      await grantConsent(id, 'faith');
      /** Each answered set's option keys and the time its rows were written. */
      const stored = async () =>
        Object.fromEntries(
          (
            await admin.db.execute<{ set_key: string; keys: string[]; at: string }>(sql`
            SELECT a.set_key, array_agg(o.key ORDER BY o.key) AS keys, max(a.created_at)::text AS at
              FROM profile_answers a JOIN options o ON o.id = a.option_id
             WHERE a.user_id = ${id}::uuid GROUP BY a.set_key`)
          ).map((row) => [row.set_key, { keys: row.keys, at: row.at }]),
        );
      await service.saveAnswers(id, { [FAITH]: ['christian'], [SMOKING]: ['never'] });
      const first = await stored();
      await service.saveAnswers(id, { [FAITH]: ['christian'], [SMOKING]: ['never'] });
      const same = await stored();
      await service.saveAnswers(id, { [FAITH]: ['muslim'], [SMOKING]: ['never'] });
      const changed = await stored();
      // The same answer again: nothing rewritten, so the shared faith spec of a match survives.
      expect(same).toEqual(first);
      // A different faith answer is rewritten; the unchanged smoking set is not.
      expect(changed[FAITH]!.keys).toEqual(['muslim']);
      expect(changed[FAITH]!.at).not.toBe(first[FAITH]!.at);
      expect(changed[SMOKING]).toEqual(first[SMOKING]);
    });

    test('a sensitive answer needs a current consent: a later withdrawal refuses it (rule 4)', async () => {
      const id = await person();
      expect((await problemOf(service.saveAnswers(id, { [FAITH]: ['christian'] }))).code).toBe(
        'consent_missing',
      );
      await grantConsent(id, 'faith');
      await grantConsent(id, 'faith', 'withdrawn');
      expect((await problemOf(service.saveAnswers(id, { [FAITH]: ['christian'] }))).code).toBe(
        'consent_missing',
      );
      const [row] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM profile_answers WHERE user_id = ${id}::uuid`);
      expect(row!.n).toBe(0);
    });

    test('preference sets: in_preferences in catalogue order; a consent-gated one only while granted (P-0779)', async () => {
      const id = await person();
      const sets = await admin.db.execute<{
        key: string;
        needs_consent: string | null;
      }>(sql`
      SELECT key, needs_consent::text AS needs_consent FROM option_sets
       WHERE in_preferences ORDER BY sort, key`);
      const open = sets.filter((set) => set.needs_consent === null).map((set) => set.key);
      const gated = sets.find((set) => set.needs_consent !== null);
      const listed = async () => (await service.preferenceSets(id)).items.map((set) => set.key);
      // No consent: only the open sets, in the catalogue's order.
      expect(await listed()).toEqual(open);
      expect(open.length).toBeGreaterThan(0);
      if (!gated) return;
      await grantConsent(id, gated.needs_consent!);
      expect(await listed()).toContain(gated.key);
      // The latest record decides: a withdrawal hides the section again (rule 4).
      await grantConsent(id, gated.needs_consent!, 'withdrawn');
      expect(await listed()).not.toContain(gated.key);
      expect(await listed()).toEqual(open);
    });

    test('profile sets: in_profile in catalogue order; a consent-gated one only while granted (P-0925)', async () => {
      const id = await person();
      const sets = await admin.db.execute<{ key: string; needs_consent: string | null }>(sql`
      SELECT key, needs_consent::text AS needs_consent FROM option_sets
       WHERE in_profile ORDER BY sort, key`);
      const open = sets.filter((set) => set.needs_consent === null).map((set) => set.key);
      const listed = async () => (await service.profileSets(id)).items.map((set) => set.key);
      expect(await listed()).toEqual(open);
      expect(open.length).toBeGreaterThan(0);
      await grantConsent(id, 'faith');
      expect(await listed()).toContain(FAITH);
      await grantConsent(id, 'faith', 'withdrawn');
      expect(await listed()).toEqual(open);
    });

    test('answers read back: what the PUT answered, nothing recomputed; a withdrawn consent hides its set until re-granted (P-0925)', async () => {
      const id = await person();
      await grantConsent(id, 'faith');
      const saved = await service.saveAnswers(id, { [FAITH]: ['christian'], [SMOKING]: ['never'] });
      expect(await service.answers(id)).toEqual(saved);
      // The stored strength is read as stored: a GET never recomputes it.
      const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
      await owner`UPDATE profiles SET profile_strength = 7 WHERE user_id = ${id}::uuid`;
      await owner.end();
      expect((await service.answers(id)).profile_strength).toBe(7);
      // Withdrawn: the row stays (sensitive.erase deletes it within 30 days, LG6), but is not shown.
      await grantConsent(id, 'faith', 'withdrawn');
      expect((await service.answers(id)).answers).toEqual({ [SMOKING]: ['never'] });
      const [row] = await admin.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM profile_answers
         WHERE user_id = ${id}::uuid AND set_key = ${FAITH}`);
      expect(row!.n).toBe(1);
      await grantConsent(id, 'faith');
      expect((await service.answers(id)).answers).toEqual(saved.answers);
    });

    test('answers read back: a member with nothing saved gets an empty record (P-0925)', async () => {
      const id = await person();
      expect((await service.answers(id)).answers).toEqual({});
    });

    test('a premium-only set is refused from an unverified member and stored from a verified one (TRX-068)', async () => {
      const unverified = await person();
      expect(
        (await problemOf(service.saveAnswers(unverified, { [DRINKING]: ['never'] }))).code,
      ).toBe('entitlement');
      const verified = await person({ verified: true });
      expect((await service.saveAnswers(verified, { [DRINKING]: ['never'] })).answers).toEqual({
        [DRINKING]: ['never'],
      });
    });

    test('P-0877: a premium section answered completes P1 (premium lifestyle), a basic one does not; saved preferences complete P3', async () => {
      const stepsOf = async (member: string) =>
        (
          await admin.db.execute<{ step: string }>(sql`
            SELECT flow::text || ':' || step AS step FROM upgrade_progress
             WHERE user_id = ${member}::uuid ORDER BY step`)
        ).map((row) => row.step);
      const member = await person({ verified: true });
      await service.saveAnswers(member, { [SMOKING]: ['never'] });
      expect(await stepsOf(member)).toEqual([]);
      await service.saveAnswers(member, { [DRINKING]: ['never'] });
      await service.saveAnswers(member, { [DRINKING]: ['never'] }); // again: still one step
      expect(await stepsOf(member)).toEqual(['premium:lifestyle']);
      await service.savePreferences(member, prefs({ age_min: 25 }));
      expect(await stepsOf(member)).toEqual(['premium:lifestyle', 'premium:preferences']);
    });

    test('savePreferences replaces the whole document, children included', async () => {
      const id = await seeker({ verified: true });
      const saved = await service.savePreferences(
        id,
        prefs({
          age_min: 25,
          intentions: ['friends'],
          options: { [SMOKING]: ['never', 'sometimes'] },
          dealbreakers: [SMOKING],
          languages: ['en'],
          include_international: true,
        }),
      );
      expect(saved).toMatchObject({
        age_min: 25,
        intentions: ['friends'],
        options: { [SMOKING]: ['never', 'sometimes'] },
        dealbreakers: [SMOKING],
        languages: ['en'],
        include_international: true,
      });
      const replaced = await service.savePreferences(id, prefs());
      expect(replaced).toEqual(DEFAULT_PREFERENCES);
    });

    test('an unverified member cannot set deal-breakers or international; nothing is written (TRX-068)', async () => {
      const id = await seeker();
      const problem = await problemOf(
        service.savePreferences(
          id,
          prefs({ options: { [SMOKING]: ['never'] }, dealbreakers: [SMOKING] }),
        ),
      );
      expect(problem.code).toBe('entitlement');
      const [row] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM partner_preferences WHERE user_id = ${id}::uuid`);
      expect(row!.n).toBe(0);
    });

    test('discoveryCount applies the hard filters (TRX-202)', async () => {
      held = {};
      const me = await seeker();
      await service.savePreferences(me, prefs({ age_min: 25, age_max: 35, max_distance_km: 10 }));
      expect(await service.poolSize(me)).toBe(0);
      await person({ birthDate: bornAgo(30) }); // counted: woman, wants men, 30, here
      await person({ birthDate: bornAgo(30), offsetM: 5_000 }); // counted: 5 km away
      await person({ birthDate: bornAgo(30), offsetM: 15_000 }); // too far
      await person({ birthDate: bornAgo(22) }); // too young
      await person({ birthDate: bornAgo(30), gender: 'man', interestedIn: 'men' }); // not shown
      await person({ birthDate: bornAgo(30), interestedIn: 'women' }); // not interested in men
      await person({ birthDate: bornAgo(30), country: 'GH' }); // another country
      await person({ birthDate: bornAgo(30), hidden: true }); // hidden
      await person({ birthDate: bornAgo(30), status: 'suspended' }); // not active
      await person({ birthDate: bornAgo(30), lastActive: 'old' }); // not active this week
      expect(await service.poolSize(me)).toBe(2);

      await service.savePreferences(
        me,
        prefs({ age_min: 25, age_max: 35, max_distance_km: 10, active_this_week: false }),
      );
      expect(await service.poolSize(me)).toBe(3);
    });

    test('P-1032: the count never searches below 2 km, saved or draft: at a stored 1 km a member 1.5 km away counts, one 3 km away does not', async () => {
      held = {};
      const me = await seeker();
      const near = prefs({ age_min: 25, age_max: 35, max_distance_km: 1 });
      await service.savePreferences(me, near);
      await person({ birthDate: bornAgo(30), offsetM: 1_500 }); // inside the 2 km floor
      await person({ birthDate: bornAgo(30), offsetM: 3_000 }); // outside it
      expect(await service.poolSize(me)).toBe(1);
      expect(await service.poolSize(me, near)).toBe(1);
      // The saved value is kept as the member chose it.
      expect((await service.preferences(me)).max_distance_km).toBe(1);
    });

    test('each filter alone excludes an otherwise perfect candidate, with and without row-level security (TRX-202)', async () => {
      held = {};
      const me = await seeker();
      const saved = prefs({ age_min: 25, age_max: 35, max_distance_km: 10, verified_only: true });
      await service.savePreferences(me, saved);
      const perfect = { birthDate: bornAgo(30), verified: true } satisfies Person;
      await person(perfect); // the one match
      const theyBlockMe = await person(perfect);
      const iBlockThem = await person(perfect);
      await block(theyBlockMe, me);
      await block(me, iBlockThem);
      await person({ ...perfect, hidden: true });
      await person({ ...perfect, incognito: true });
      await person({ ...perfect, intention: 'friends' });
      await person({ ...perfect, verified: false });
      await person({ ...perfect, status: 'suspended' });
      await person({ ...perfect, lastActive: 'old' });
      // Through the service: the member's transaction, where `profiles_read` also hides hidden
      // profiles and blocked pairs.
      expect(await service.poolSize(me)).toBe(1);
      // The store's SQL alone, as the admin role (no row-level security): every filter must hold
      // by itself, so a policy change can never let a blocked or hidden member into the count.
      const { options: _o, dealbreakers: _d, languages: _l, ...preferences } = saved;
      const direct = await admin.db.transaction((tx) =>
        countMatches(tx as unknown as Tx, me, {
          preferences,
          dealbreakers: [],
          international: false,
          limit: 1000,
        }),
      );
      expect(direct).toBe(1);
    });

    test('a sensitive deal-breaker counts only under the candidate’s current consent, changing the moment it is withdrawn (TRX-208)', async () => {
      const me = await seeker({ verified: true });
      await service.savePreferences(
        me,
        prefs({
          age_min: 25,
          age_max: 35,
          max_distance_km: 10,
          options: { [GENOTYPE]: ['aa'] },
          dealbreakers: [GENOTYPE],
        }),
      );
      const candidate = await person({ birthDate: bornAgo(30) });
      await grantConsent(candidate, 'genotype');
      await service.saveAnswers(candidate, { [GENOTYPE]: ['aa'] });
      held = { 'profile.premium_sections': true };
      expect(await service.poolSize(me)).toBe(1);
      // The answer row is still there (LG6 allows 30 days), but it no longer decides the count.
      await grantConsent(candidate, 'genotype', 'withdrawn');
      expect(await service.poolSize(me)).toBe(0);
      await grantConsent(candidate, 'genotype');
      expect(await service.poolSize(me)).toBe(1);
      held = {};
    });

    test('a blocked pair never counts, either way, including a block made after preferences were saved', async () => {
      held = {};
      const me = await seeker();
      await service.savePreferences(me, prefs({ age_min: 25, age_max: 35, max_distance_km: 10 }));
      const theyBlockMe = await person({ birthDate: bornAgo(30) });
      const iBlockThem = await person({ birthDate: bornAgo(30) });
      await person({ birthDate: bornAgo(30) });
      expect(await service.poolSize(me)).toBe(3);
      await block(theyBlockMe, me);
      await block(me, iBlockThem);
      expect(await service.poolSize(me)).toBe(1);
    });

    test('without a point, the member’s city stands in for distance', async () => {
      held = {};
      const [city] = await admin.db.execute<{ id: number }>(sql`
      INSERT INTO cities (country, name, ascii_name, centroid, timezone)
      VALUES ('NG', ${`Test ${run}`}, ${`Test ${run}`},
              ST_SetSRID(ST_MakePoint(${LON}, ${LAT}), 4326)::geography, 'Africa/Lagos')
      RETURNING id`);
      const cityId = Number(city!.id);
      const me = await seeker({ offsetM: null, cityId });
      await service.savePreferences(me, prefs({ age_min: 98, age_max: 99 }));
      await person({ birthDate: bornAgo(98), offsetM: null, cityId });
      await person({ birthDate: bornAgo(98), offsetM: 900_000, cityId: null });
      expect(await service.poolSize(me)).toBe(1);
    });

    test('deal-breakers count only with premium sections held (TRX-068)', async () => {
      const me = await seeker({ verified: true });
      await service.savePreferences(
        me,
        prefs({
          age_min: 25,
          age_max: 35,
          max_distance_km: 10,
          options: { [SMOKING]: ['never'] },
          dealbreakers: [SMOKING],
        }),
      );
      const never = await person({ birthDate: bornAgo(30) });
      await service.saveAnswers(never, { [SMOKING]: ['never'] });
      const sometimes = await person({ birthDate: bornAgo(30) });
      await service.saveAnswers(sometimes, { [SMOKING]: ['sometimes'] });
      await person({ birthDate: bornAgo(30) }); // no answer
      held = {};
      expect(await service.poolSize(me)).toBe(3);
      held = { 'profile.premium_sections': true };
      expect(await service.poolSize(me)).toBe(1);
      held = {};
    });

    test('GAP-MOD07-44, -45: a draft counts before deal-breakers and says so; the same document saved still applies them; nothing saved', async () => {
      const me = await seeker({ verified: true });
      const draft = prefs({
        age_min: 25,
        age_max: 35,
        max_distance_km: 10,
        options: { [SMOKING]: ['never'] },
        dealbreakers: [SMOKING],
      });
      const never = await person({ birthDate: bornAgo(30) });
      await service.saveAnswers(never, { [SMOKING]: ['never'] });
      const sometimes = await person({ birthDate: bornAgo(30) });
      await service.saveAnswers(sometimes, { [SMOKING]: ['sometimes'] });
      await person({ birthDate: bornAgo(30) }); // no answer
      // Before deal-breakers, with or without premium sections: all three.
      held = {};
      expect(await service.poolSize(me, draft)).toBe(3);
      held = { 'profile.premium_sections': true };
      expect(await service.poolSize(me, draft)).toBe(3);
      expect(await service.discoveryCount(me, draft)).toEqual({
        count: 0,
        more: false,
        few: true,
        dealbreakers_applied: false,
      });
      // A draft writes nothing.
      const [none] = await admin.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM partner_preferences WHERE user_id = ${me}::uuid`);
      expect(none!.n).toBe(0);
      // The saved count is unchanged: the same document saved applies its deal-breaker with
      // premium sections held, and counts the same as the draft without them.
      await service.savePreferences(me, draft);
      expect(await service.poolSize(me)).toBe(1);
      expect(await service.discoveryCount(me)).not.toHaveProperty('dealbreakers_applied');
      held = {};
      expect(await service.poolSize(me)).toBe(await service.poolSize(me, draft));
      // An unverified member's draft deal-breakers are ignored, never refused (PUT refuses them).
      const unverified = await seeker();
      await service.saveAnswers(await person({ birthDate: bornAgo(30) }), {
        [SMOKING]: ['sometimes'],
      });
      expect(await service.poolSize(unverified, draft)).toBe(1);
      // A draft the PUT would refuse as invalid is 422 here too.
      const bad = await problemOf(service.discoveryCount(me, prefs({ languages: ['zz'] })));
      expect(bad.code).toBe('validation');
    });

    test('GAP-MOD07-44: a pool of 1 to 4 never answers its size, saved or draft; 0 and 5 do; above, rounded down to 5s', async () => {
      held = {};
      const me = await seeker();
      const draft = prefs({ age_min: 25, age_max: 35, max_distance_km: 10 });
      await service.savePreferences(me, draft);
      const both = async () => [
        await service.discoveryCount(me),
        await service.discoveryCount(me, draft),
      ];
      expect(await both()).toEqual(Array(2).fill({ count: 0, more: false, few: false }));
      for (let size = 1; size <= 4; size += 1) {
        await person({ birthDate: bornAgo(30) });
        expect(await service.poolSize(me)).toBe(size);
        expect(await both()).toEqual(Array(2).fill({ count: 0, more: false, few: true }));
      }
      await person({ birthDate: bornAgo(30) });
      expect(await both()).toEqual(Array(2).fill({ count: 5, more: false, few: false }));
      // Above the floor, rounded down to a multiple of 5 (review of #708): 12 and 13 read 10.
      for (let size = 6; size <= 12; size += 1) await person({ birthDate: bornAgo(30) });
      expect(await service.poolSize(me)).toBe(12);
      expect(await both()).toEqual(Array(2).fill({ count: 10, more: false, few: false }));
      await person({ birthDate: bornAgo(30) });
      expect(await service.poolSize(me)).toBe(13);
      expect(await both()).toEqual(Array(2).fill({ count: 10, more: false, few: false }));
    });

    test('international drops the place filters only with the entitlement held (TRX-068, TRX-202)', async () => {
      const me = await seeker({ verified: true });
      // Ages 98–99 keep other suites' rows out; the far candidate is in another country.
      await service.savePreferences(
        me,
        prefs({ age_min: 98, age_max: 99, include_international: true }),
      );
      held = {};
      const before = await service.poolSize(me);
      await person({ birthDate: bornAgo(98), country: 'GH', offsetM: 2_000_000 });
      expect(await service.poolSize(me)).toBe(before);
      held = { 'discovery.international': true };
      expect(await service.poolSize(me)).toBeGreaterThanOrEqual(before + 1);
      held = {};
    });

    test('a member with no saved preferences is counted with the defaults', async () => {
      held = {};
      const me = await seeker();
      await person({ birthDate: bornAgo(30) });
      expect(await service.poolSize(me)).toBeGreaterThanOrEqual(1);
    });
  },
);
