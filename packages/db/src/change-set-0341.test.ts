import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0341_deck_query_plan.sql (P-1157, TRX-931): discovery_candidates(), given a
// cheaper plan (two indexes, set-based deal-breakers and shared counts, a bounded top-N, the band
// as an expression), returns exactly what its 0333 body returned. The 0333 body is created as a
// test-only function, discovery_candidates_old(), inside one owner transaction that is always
// rolled back, next to a varied fixture set (viewers of every kind, candidates differing in every
// fact rule 12 and rule 13 read, and every relation between the two); both are called for every
// viewer, tab, limit and deal-breaker flag, and must return the same rows in the same order.
// Control candidates prove the rules matter in the fixtures (a blocked twin is absent from both,
// its twin present). The members sit at a random spot near the South Pole, in test-only countries
// (QN, QO, QP), so no other run's rows are near them; any that were would be in both answers alike.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const MIGRATION = readFileSync(join(MIGRATIONS, '0341_deck_query_plan.sql'), 'utf8');

/** The 0333 body of discovery_candidates(), verbatim, renamed discovery_candidates_old(). */
const oldBody = () => {
  const text = readFileSync(join(MIGRATIONS, '0333_deck_query_rewrite.sql'), 'utf8');
  const head = 'CREATE OR REPLACE FUNCTION discovery_candidates(';
  const start = text.indexOf(head);
  const end = text.indexOf('END $$;', start) + 'END $$;'.length;
  return text
    .slice(start, end)
    .replace(head, 'CREATE OR REPLACE FUNCTION discovery_candidates_old(');
};

type Tx = postgres.TransactionSql;
class Rollback extends Error {}
const rolledBack = async <T>(run: (tx: Tx) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  await owner
    .begin(async (tx) => {
      value = await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return value as T;
};

afterAll(async () => {
  await owner.end();
});

// A random spot near the South Pole; ~0.009° of latitude is 1 km.
const LAT = -75 - Math.random() * 5;
const LON = -170 + Math.random() * 340;
const point = (km: number | null) =>
  km === null ? null : `SRID=4326;POINT(${LON} ${LAT + km * 0.009})`;
const HOME = 'QN';
const ABROAD = 'QO';
const ELSEWHERE = 'QP';
const SET = `test_${randomUUID()
  .slice(0, 8)
  .replace(/[0-9]/g, (digit) => 'abcdefghij'[Number(digit)]!)}`;
const letters = (n: number) =>
  `${'abcdefghijklmnopqrstuvwxyz'[n % 26]}${'abcdefghijklmnopqrstuvwxyz'[Math.floor(n / 26) % 26]}`;

interface Person {
  gender: 'man' | 'woman';
  interestedIn: 'men' | 'women' | 'both';
  age: number;
  km: number | null;
  intention: string;
  country: string;
  role?: string;
  verified?: boolean;
  activeHoursAgo?: number | null;
  showDistance?: boolean;
  incognito?: boolean;
  hidden?: boolean;
  status?: string;
  usersCountry?: string | null;
  prefs?: {
    showMe: string;
    ageMin: number;
    ageMax: number;
    maxKm: number;
    /** null: every intention (the column is NOT NULL; only a missing row leaves it open). */
    intentions: string[] | null;
    verifiedOnly?: boolean;
    activeThisWeek?: boolean;
  } | null;
}

const KMS = [0, 0.5, 1.5, 1.95, 2.05, 3, 4.9, 5.1, 9, 11, 24, 26, 49, 60, 99, 120, 600, null];
const ROLES = ['BASIC', 'ACTIVE', 'CLASSIC', 'SUPER', 'PENDING_REVIEW'];
const INTENTIONS = ['long_term', 'long_open_short', 'short_term', 'friends', 'figuring_out'];
const INTERESTS = ['men', 'women', 'both'] as const;
const ACTIVE_HOURS = [1, 72, 480, null];

/** The j-th generated candidate: every fact rule 12 and rule 13 read varies with j. */
const generated = (j: number): Person => ({
  gender: j % 2 === 0 ? 'man' : 'woman',
  interestedIn: INTERESTS[j % 3]!,
  age: 19 + ((j * 7) % 50),
  km: KMS[j % KMS.length]!,
  intention: INTENTIONS[j % 5]!,
  country: j % 7 === 0 ? ABROAD : j % 7 === 1 ? ELSEWHERE : HOME,
  role: ROLES[j % 5],
  verified: j % 10 === 0 ? true : undefined,
  activeHoursAgo: ACTIVE_HOURS[j % 4],
  showDistance: j % 5 !== 0,
  incognito: j % 6 === 0,
  hidden: j % 19 === 0,
  status:
    j % 17 === 5 ? 'suspended' : j % 17 === 6 ? 'restricted' : j % 17 === 7 ? 'banned' : undefined,
  prefs:
    j % 4 === 0
      ? null
      : {
          showMe: INTERESTS[(j + 1) % 3]!,
          ageMin: 18 + (j % 3) * 5,
          ageMax: 35 + (j % 4) * 10,
          maxKm: 50,
          intentions: null,
        },
});

const CANDIDATES = 120;
const LIMITS = [50, 7, 1, 0, -3, 500, null];
const FLAGS = [false, true, null];
const TABS = ['for_you', 'international'];

/**
 * The functions whose logic discovery_candidates() (0341) carries inlined, pinned by
 * md5(pg_get_functiondef()). A changed definition fails here, so the inlined copy is brought in
 * step before the pin moves.
 */
const INLINED: Record<string, string> = {
  'is_blocked_pair(uuid, uuid)': '82ae336c795e916622e40be77a374dd9',
  'account_restriction_live(uuid, text)': '8b13c4935e8de8e66655a084ec357f04',
  'incognito_entitled(member_role_t)': 'a83c5624c6bd63d0868cac708b02afd6',
  // 0383 (P-1441): only its visibility check gained `paused_at IS NULL`, which the deck's pool
  // applies itself; the inlined deal-breaker logic is unchanged.
  'dealbreaker_match_count(uuid, uuid[])': '201626cdf4df592e72274d45e328aa5a',
  'age_years(date, date)': 'b23cce94cadeb6f74ba039337430a3f4',
  'shared_spec_keys(uuid, uuid, uuid)': '749db919f6da8d0f9840c0e2cd8d6934',
};

/** One message per inlined function whose definition no longer matches its pin. */
const drift = async (sql: postgres.Sql | Tx): Promise<string[]> => {
  const changed: string[] = [];
  for (const [signature, pin] of Object.entries(INLINED)) {
    const [row] = await sql<{ md5: string }[]>`
      SELECT md5(pg_get_functiondef(${signature}::regprocedure)) AS md5`;
    if (row!.md5 !== pin) {
      const name = signature.slice(0, signature.indexOf('('));
      changed.push(
        `${name} changed: update discovery_candidates' inlined copy (migration 0341) to match, then re-pin`,
      );
    }
  }
  return changed;
};

describe.skipIf(!ready)(
  '0341 · discovery_candidates() given a cheaper plan, every rule kept (P-1157)',
  () => {
    test('0333 is the body 0341 replaces: the last definition before it', () => {
      const defining = readdirSync(MIGRATIONS)
        .filter((file) => file.endsWith('.sql') && file < '0341')
        .sort()
        .filter((file) =>
          readFileSync(join(MIGRATIONS, file), 'utf8').includes(
            'CREATE OR REPLACE FUNCTION discovery_candidates(',
          ),
        );
      expect(defining.at(-1)).toBe('0333_deck_query_rewrite.sql');
      expect(oldBody()).toContain('CROSS JOIN LATERAL');
    });

    test('the old and the new body return the same rows in the same order for every viewer, tab, limit and deal-breaker flag', async () => {
      const result = await rolledBack(async (tx) => {
        // Applied again here, so this run checks the file on disk.
        await tx.unsafe(MIGRATION);
        await tx.unsafe(oldBody());

        for (const code of [HOME, ABROAD, ELSEWHERE]) {
          await tx`
          INSERT INTO countries (iso2, name_key, dial_code)
          VALUES (${code}, ${`country.${code.toLowerCase()}`}, '+999') ON CONFLICT (iso2) DO NOTHING`;
        }

        // Specs: two shown sets, one unshown, one shown but consent-gated (faith).
        const sets = { a: `${SET}_a`, b: `${SET}_b`, un: `${SET}_un`, faith: `${SET}_fa` };
        await tx`
        INSERT INTO option_sets (key, label_key, needs_consent, show_on_profile)
        VALUES (${sets.a}, 'test.a', NULL, true), (${sets.b}, 'test.b', NULL, true),
               (${sets.un}, 'test.un', NULL, false), (${sets.faith}, 'test.fa', 'faith', true)`;
        await tx`
        INSERT INTO options (set_key, key, label_key, sort, is_prefer_not_to_say)
        VALUES (${sets.a}, 'a1', 'test.a1', 2, false), (${sets.a}, 'a2', 'test.a2', 1, false),
               (${sets.a}, 'a3', 'test.a3', 3, false), (${sets.a}, 'pnts', 'test.pnts', 9, true),
               (${sets.b}, 'b1', 'test.b1', 1, false), (${sets.b}, 'b2', 'test.b2', 1, false),
               (${sets.un}, 'u1', 'test.u1', 1, false), (${sets.faith}, 'f1', 'test.f1', 1, false),
               (${sets.faith}, 'f2', 'test.f2', 2, false)`;
        const answer = (user: string, set: string, keys: string[]) => tx`
        INSERT INTO profile_answers (user_id, option_id, set_key)
        SELECT ${user}, id, set_key FROM options
         WHERE set_key = ${set} AND key = ANY(${keys}::text[])`;
        const consent = (user: string, action: string, minutesAgo: number) => tx`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
        VALUES (${user}, 'faith', ${action}::consent_action_t, '1.0', 'P1143',
                now() - make_interval(mins => ${minutesAgo}))`;

        let serial = 0;
        const person = async (p: Person): Promise<string> => {
          serial += 1;
          const role = p.role ?? 'BASIC';
          const verified = p.verified ?? ['ACTIVE', 'CLASSIC', 'SUPER'].includes(role);
          const hours = p.activeHoursAgo === undefined ? 1 : p.activeHoursAgo;
          const [row] = await tx<{ id: string }[]>`
          INSERT INTO users (email, first_name, role, status, is_verified, verified_at,
                             last_active_at, country)
          VALUES (${`p1143-${randomUUID()}@example.test`}, 'Synthetic', ${role}::member_role_t,
                  'active', ${verified}, ${verified ? new Date() : null},
                  ${hours === null ? null : new Date(Date.now() - hours * 3_600_000)},
                  ${p.usersCountry === undefined ? p.country : p.usersCountry})
          RETURNING id::text AS id`;
          const id = row!.id;
          await tx`
          INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                                location, country, is_hidden, incognito, show_distance)
          VALUES (${id}, ${`Eq ${letters(serial)}`},
                  current_date - make_interval(years => ${p.age}) - interval '10 days',
                  ${p.gender}::gender_t, ${p.interestedIn}::interest_t,
                  ${p.intention}::intention_t, ${point(p.km)}::geography, ${p.country},
                  ${p.hidden ?? false}, ${p.incognito ?? false}, ${p.showDistance ?? true})`;
          if (p.prefs) {
            await tx`
            INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                             intentions, verified_only, active_this_week)
            VALUES (${id}, ${p.prefs.showMe}::interest_t, ${p.prefs.ageMin}, ${p.prefs.ageMax},
                    ${p.prefs.maxKm},
                    ${`{${(p.prefs.intentions ?? INTENTIONS).join(',')}}`}::intention_t[],
                    ${p.prefs.verifiedOnly ?? false}, ${p.prefs.activeThisWeek ?? false})`;
          }
          if (p.status) {
            await tx`UPDATE users SET status = ${p.status}::account_status_t WHERE id = ${id}`;
          }
          return id;
        };
        const monday = new Date();
        monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
        const week = monday.toISOString().slice(0, 10);
        const spotlight = (user: string, status: string, fromHours: number, toHours: number) => tx`
        INSERT INTO spotlight_rotations (user_id, week_start, turn_no, starts_at, ends_at, status)
        VALUES (${user}, ${week}, 1, now() + make_interval(hours => ${fromHours}),
                now() + make_interval(hours => ${toHours}), ${status})`;
        const react = (
          actor: string,
          target: string,
          kind: string,
          passCount = 0,
          undone = false,
        ) =>
          tx`
          INSERT INTO reactions (actor_id, target_id, kind, client_reaction_id, pass_count,
                                 undone_at, undone_via)
          VALUES (${actor}, ${target}, ${kind}::reaction_t, ${randomUUID()}, ${passCount},
                  ${undone ? new Date() : null}, ${undone ? 'undo_toast' : null})`;
        const block = (blocker: string, blocked: string, undone = false) => tx`
        INSERT INTO blocks (blocker_id, blocked_id, surface, unblocked_at, unblock_via)
        VALUES (${blocker}, ${blocked}, 'spec_profile', ${undone ? new Date() : null},
                ${undone ? 'blocked_list' : null})`;
        const cooldown = (user: string, other: string, live: boolean) => tx`
        INSERT INTO pair_cooldowns (user_id, other_id, reason, until)
        VALUES (${user}, ${other}, 'pass',
                now() + ${live ? '1 day' : '-1 minute'}::interval)`;
        const restrict = (
          user: string,
          scope: string,
          how: 'live' | 'lifted' | 'ended' | 'future',
        ) =>
          tx`
          INSERT INTO account_restrictions (user_id, kind, scope, source, reason_code, starts_at,
                                            ends_at, lifted_at)
          VALUES (${user}, 'restricted', ${`{${scope}}`}::text[], 'moderator', 'test',
                  now() + ${how === 'future' ? '1 hour' : '-2 hours'}::interval,
                  ${how === 'ended' ? new Date(Date.now() - 3_600_000) : null},
                  ${how === 'lifted' ? new Date() : null})`;

        // The viewers: every kind of preference, plan, place and Incognito.
        const viewers: Record<string, string> = {};
        viewers.narrow = await person({
          gender: 'woman',
          interestedIn: 'men',
          age: 30,
          km: 0,
          intention: 'long_term',
          country: HOME,
          prefs: {
            showMe: 'men',
            ageMin: 25,
            ageMax: 40,
            maxKm: 10,
            intentions: ['long_term', 'short_term'],
          },
        });
        viewers.noPrefs = await person({
          gender: 'man',
          interestedIn: 'women',
          age: 33,
          km: 1,
          intention: 'friends',
          country: HOME,
          role: 'SUPER',
          incognito: true,
        });
        viewers.floor = await person({
          gender: 'woman',
          interestedIn: 'both',
          age: 27,
          km: 0,
          intention: 'short_term',
          country: HOME,
          role: 'CLASSIC',
          prefs: {
            showMe: 'both',
            ageMin: 18,
            ageMax: 99,
            maxKm: 1,
            intentions: null,
            verifiedOnly: true,
            activeThisWeek: true,
          },
        });
        viewers.wide = await person({
          gender: 'man',
          interestedIn: 'both',
          age: 45,
          km: 0.2,
          intention: 'figuring_out',
          country: HOME,
          role: 'ACTIVE',
          prefs: { showMe: 'both', ageMin: 18, ageMax: 70, maxKm: 500, intentions: null },
        });
        viewers.noPoint = await person({
          gender: 'woman',
          interestedIn: 'men',
          age: 29,
          km: null,
          intention: 'long_term',
          country: HOME,
          usersCountry: ABROAD,
          prefs: { showMe: 'both', ageMin: 18, ageMax: 99, maxKm: 25, intentions: null },
        });
        viewers.week = await person({
          gender: 'woman',
          interestedIn: 'both',
          age: 35,
          km: 3,
          intention: 'long_open_short',
          country: HOME,
          prefs: {
            showMe: 'both',
            ageMin: 20,
            ageMax: 60,
            maxKm: 25,
            intentions: ['long_term', 'long_open_short', 'short_term', 'friends', 'figuring_out'],
            activeThisWeek: true,
          },
        });
        // A member with no profile: no deck from either body.
        const [bare] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, role, status, last_active_at)
        VALUES (${`p1143-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
        RETURNING id::text AS id`;
        viewers.noProfile = bare!.id;

        // International: countries chosen, the viewer's own home skipped.
        await tx`
        INSERT INTO international_countries (user_id, country)
        VALUES (${viewers.narrow!}, ${ABROAD}), (${viewers.noPrefs!}, ${ABROAD}),
               (${viewers.noPrefs!}, ${HOME}), (${viewers.wide!}, ${ABROAD}),
               (${viewers.wide!}, ${ELSEWHERE}), (${viewers.noPoint!}, ${ABROAD}),
               (${viewers.noPoint!}, ${ELSEWHERE}), (${viewers.week!}, ${ELSEWHERE})`;

        // Viewers' answers, and deal-breakers (one plain, one consent-gated, one with no options).
        await answer(viewers.narrow!, sets.a, ['a1', 'a2', 'pnts']);
        await answer(viewers.narrow!, sets.b, ['b1']);
        await answer(viewers.narrow!, sets.un, ['u1']);
        await answer(viewers.narrow!, sets.faith, ['f1']);
        await answer(viewers.wide!, sets.a, ['a3']);
        await answer(viewers.wide!, sets.b, ['b1', 'b2']);
        await answer(viewers.floor!, sets.a, ['a1']);
        await answer(viewers.week!, sets.b, ['b2']);
        await tx`
        INSERT INTO partner_preference_sections (user_id, set_key, is_dealbreaker)
        VALUES (${viewers.narrow!}, ${sets.a}, true), (${viewers.narrow!}, ${sets.b}, false),
               (${viewers.wide!}, ${sets.faith}, true), (${viewers.wide!}, ${sets.un}, true),
               (${viewers.wide!}, ${sets.a}, true),
               (${viewers.week!}, ${sets.b}, true), (${viewers.noPrefs!}, ${sets.a}, true)`;
        await tx`
        INSERT INTO partner_preference_options (user_id, option_id, set_key)
        SELECT v.id, o.id, o.set_key
          FROM options o
          JOIN (VALUES (${viewers.narrow!}::uuid, ${sets.a}, 'a1'), (${viewers.narrow!}::uuid, ${sets.a}, 'a3'),
                       (${viewers.narrow!}::uuid, ${sets.b}, 'b2'), (${viewers.wide!}::uuid, ${sets.faith}, 'f1'),
                       (${viewers.wide!}::uuid, ${sets.a}, 'a1'), (${viewers.wide!}::uuid, ${sets.a}, 'a2'),
                       (${viewers.week!}::uuid, ${sets.b}, 'b1'), (${viewers.week!}::uuid, ${sets.b}, 'b2'),
                       (${viewers.noPrefs!}::uuid, ${sets.a}, 'a2'))
               AS v(id, set_key, key) ON v.set_key = o.set_key AND v.key = o.key`;

        // The generated candidates, their specs, Spotlight turns and restrictions.
        const pool: string[] = [];
        for (let j = 0; j < CANDIDATES; j += 1) {
          const id = await person(generated(j));
          pool.push(id);
          if (j % 4 !== 3) await answer(id, sets.a, [['a1', 'a2', 'a3', 'pnts'][j % 4]!]);
          if (j % 3 !== 0) await answer(id, sets.b, j % 3 === 1 ? ['b1'] : ['b1', 'b2']);
          if (j % 5 === 0) await answer(id, sets.un, ['u1']);
          if (j % 2 === 0) await answer(id, sets.faith, [j % 4 === 0 ? 'f1' : 'f2']);
          if (j % 8 === 0) await consent(id, 'granted', 10);
          if (j % 8 === 4) {
            await consent(id, 'granted', 20);
            await consent(id, 'withdrawn', 10);
          }
          if (j % 11 === 0) await spotlight(id, 'live', -1, 1);
          if (j % 11 === 1) await spotlight(id, 'scheduled', -1, 1);
          if (j % 11 === 2) await spotlight(id, 'live', -3, -1);
          if (j % 13 === 0) await restrict(id, 'discovery', 'live');
          if (j % 13 === 1) await restrict(id, 'discovery', 'lifted');
          if (j % 13 === 2) await restrict(id, 'discovery', 'ended');
          if (j % 13 === 3) await restrict(id, 'group_posts', 'live');
          if (j % 13 === 4) await restrict(id, 'discovery', 'future');
        }
        // Every relation between a viewer and a candidate, spread over the pairs.
        const named = Object.entries(viewers).filter(([name]) => name !== 'noProfile');
        for (const [i, [, viewer]] of named.entries()) {
          for (const [j, cand] of pool.entries()) {
            switch ((i * 7 + j * 3) % 20) {
              case 0:
                await block(viewer, cand);
                break;
              case 1:
                await block(cand, viewer);
                break;
              case 2:
                await block(viewer, cand, true);
                break;
              case 3:
                await tx`INSERT INTO hidden_profiles (user_id, hidden_user_id) VALUES (${viewer}, ${cand})`;
                break;
              case 4:
                await cooldown(viewer, cand, true);
                break;
              case 5:
                await cooldown(cand, viewer, true);
                break;
              case 6:
                await cooldown(viewer, cand, false);
                break;
              case 7:
                await react(viewer, cand, 'like');
                break;
              case 8:
                await react(viewer, cand, 'somewhat');
                break;
              case 9:
                await react(viewer, cand, 'like', 0, true);
                break;
              case 10:
                await react(viewer, cand, 'pass', 1);
                break;
              case 11:
                await react(viewer, cand, 'pass', 2);
                break;
              case 12:
                await react(cand, viewer, 'like');
                break;
              case 13:
                await react(cand, viewer, 'somewhat');
                break;
              case 14:
                await react(cand, viewer, 'like', 0, true);
                break;
              case 15:
                await react(cand, viewer, 'pass', 2);
                break;
              default:
                break;
            }
          }
        }

        // Controls for the narrow viewer: Spotlight and her shown specs, so each would rank first;
        // each but `ok` (and `incognitoLiked`) differs from it by one rule.
        const twin = async () => {
          const id = await person({
            gender: 'man',
            interestedIn: 'women',
            age: 31,
            km: 1,
            intention: 'long_term',
            country: HOME,
            role: 'SUPER',
          });
          await answer(id, sets.a, ['a1', 'a2']);
          await answer(id, sets.b, ['b1']);
          await spotlight(id, 'live', -1, 1);
          return id;
        };
        const v = viewers.narrow!;
        const controls = {
          ok: await twin(),
          blockedByViewer: await twin(),
          blockedViewer: await twin(),
          liked: await twin(),
          incognito: await twin(),
          incognitoLiked: await twin(),
          restricted: await twin(),
        };
        await block(v, controls.blockedByViewer);
        await block(controls.blockedViewer, v);
        await react(v, controls.liked, 'like');
        await tx`UPDATE profiles SET incognito = true
                WHERE user_id IN (${controls.incognito}, ${controls.incognitoLiked})`;
        await react(controls.incognitoLiked, v, 'like');
        await restrict(controls.restricted, 'discovery', 'live');
        // The 2 km floor: the floor viewer saved 1 km; 1.5 km is in, 2.5 km is out.
        const floorIn = await person({
          gender: 'man',
          interestedIn: 'both',
          age: 40,
          km: 1.5,
          intention: 'friends',
          country: HOME,
          role: 'ACTIVE',
        });
        const floorOut = await person({
          gender: 'man',
          interestedIn: 'both',
          age: 40,
          km: 2.5,
          intention: 'friends',
          country: HOME,
          role: 'ACTIVE',
        });

        // Both bodies, every combination, as the viewer's member context.
        type Row = Record<string, unknown>;
        const call = async (
          fn: string,
          viewer: string,
          tab: string,
          limit: number | null,
          flag: boolean | null,
        ): Promise<Row[] | string> => {
          try {
            return await tx.savepoint(async (sp) => {
              await sp`SELECT set_config('app.user_id', ${viewer}, true)`;
              const rows = await sp.unsafe(
                `SELECT * FROM ${fn}($1::uuid, $2::text, $3::integer, $4::boolean)`,
                [viewer, tab, limit, flag],
              );
              return rows.map((row) => ({ ...row }));
            });
          } catch (error) {
            return String((error as { code?: string }).code ?? error);
          }
        };
        const mismatches: string[] = [];
        let compared = 0;
        let nonEmpty = 0;
        let rowsSeen = 0;
        const seen = new Set<string>();
        const answers: Record<string, Row[] | string> = {};
        for (const [name, viewer] of Object.entries(viewers)) {
          for (const tab of [...TABS, 'nearby']) {
            for (const limit of LIMITS) {
              for (const flag of FLAGS) {
                const before = await call('discovery_candidates_old', viewer, tab, limit, flag);
                const after = await call('discovery_candidates', viewer, tab, limit, flag);
                const key = `${name}/${tab}/${limit}/${flag}`;
                compared += 1;
                if (JSON.stringify(before) !== JSON.stringify(after)) mismatches.push(key);
                answers[key] = after;
                if (Array.isArray(after) && after.length > 0) {
                  nonEmpty += 1;
                  rowsSeen += after.length;
                  for (const row of after) seen.add(String(row.user_id));
                }
              }
            }
          }
        }
        // Asked for another member: both refuse alike.
        await tx`SELECT set_config('app.user_id', ${viewers.wide!}, true)`;
        const refusedOld = await tx
          .savepoint((sp) => sp`SELECT * FROM discovery_candidates_old(${v}, 'for_you', 50, false)`)
          .then(
            () => 'ok',
            (error: { code?: string }) => error.code,
          );
        const refusedNew = await tx
          .savepoint((sp) => sp`SELECT * FROM discovery_candidates(${v}, 'for_you', 50, false)`)
          .then(
            () => 'ok',
            (error: { code?: string }) => error.code,
          );

        const idsOf = (key: string) => (answers[key] as Row[]).map((row) => String(row.user_id));
        return {
          mismatches,
          compared,
          nonEmpty,
          rowsSeen,
          distinct: seen.size,
          refused: [refusedOld, refusedNew],
          narrow: idsOf('narrow/for_you/50/false'),
          narrowOld: (await call('discovery_candidates_old', v, 'for_you', 50, false)) as Row[],
          floor: idsOf('floor/for_you/50/false'),
          controls,
          floorIn,
          floorOut,
          nearby: answers['narrow/nearby/50/false'],
          noProfile: answers['noProfile/for_you/50/false'],
        };
      });

      // Every combination compared, none differing, and the comparisons were not empty ones.
      expect(result.mismatches).toEqual([]);
      expect(result.compared).toBe(7 * 3 * LIMITS.length * FLAGS.length);
      expect(result.nonEmpty).toBeGreaterThan(120);
      expect(result.distinct).toBeGreaterThan(50);
      expect(result.rowsSeen).toBeGreaterThan(850);
      expect(result.refused).toEqual(['42501', '42501']);
      expect(result.nearby).toBe('22023');
      expect(result.noProfile).toEqual([]);

      // Positive controls: each rule matters here, in both bodies.
      const c = result.controls;
      const narrowOld = result.narrowOld.map((row) => String(row.user_id));
      for (const list of [result.narrow, narrowOld]) {
        expect({
          ok: list.includes(c.ok),
          incognitoLiked: list.includes(c.incognitoLiked),
          blockedByViewer: list.includes(c.blockedByViewer),
          blockedViewer: list.includes(c.blockedViewer),
          liked: list.includes(c.liked),
          incognito: list.includes(c.incognito),
          restricted: list.includes(c.restricted),
        }).toEqual({
          ok: true,
          incognitoLiked: true,
          blockedByViewer: false,
          blockedViewer: false,
          liked: false,
          incognito: false,
          restricted: false,
        });
      }
      expect([
        result.floor.includes(result.floorIn),
        result.floor.includes(result.floorOut),
      ]).toEqual([true, false]);
    }, 300_000);

    test('the same function kind: signature, result, definer, volatility, parallel safety, search_path and grants', async () => {
      const found = await rolledBack(async (tx) => {
        await tx.unsafe(oldBody());
        const shape = (name: string) => tx<Record<string, unknown>[]>`
        SELECT pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result,
               p.prosecdef AS definer, p.provolatile AS volatility, p.proparallel AS parallel,
               p.proconfig AS config, l.lanname AS language
          FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
         WHERE p.proname = ${name} AND p.pronamespace = 'public'::regnamespace`;
        const [now] = await shape('discovery_candidates');
        const [was] = await shape('discovery_candidates_old');
        const [acl] = await tx<{ api: boolean; worker: boolean; public: boolean }[]>`
        SELECT has_function_privilege('app_api', 'discovery_candidates(uuid, text, integer, boolean)', 'EXECUTE') AS api,
               has_function_privilege('app_worker', 'discovery_candidates(uuid, text, integer, boolean)', 'EXECUTE') AS worker,
               EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                        WHERE p.oid = 'discovery_candidates(uuid, text, integer, boolean)'::regprocedure
                          AND x.grantee = 0) AS public`;
        return { now: { ...now }, was: { ...was }, acl: { ...acl } };
      });
      expect(found.now).toEqual(found.was);
      expect(found.now.definer).toBe(true);
      expect(found.acl).toEqual({ api: true, worker: true, public: false });
    });

    test('a second run changes nothing: the definition and its grants stay', async () => {
      const after = await rolledBack(async (tx) => {
        const state = () => tx<{ def: string; acl: string | null }[]>`
        SELECT md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl FROM pg_proc p
         WHERE p.proname = 'discovery_candidates' AND p.pronamespace = 'public'::regnamespace`;
        await tx.unsafe(MIGRATION);
        const before = [...(await state())];
        await tx.unsafe(MIGRATION);
        return { before, after: [...(await state())] };
      });
      expect(after.after).toEqual(after.before);
      expect(after.before).toHaveLength(1);
    });

    test('drift pin: the functions whose logic the deck query inlines keep the definitions it copied', async () => {
      expect(await drift(owner)).toEqual([]);
      // Positive control: a redefinition (rolled back) is reported, by name.
      const changed = await rolledBack(async (tx) => {
        await tx.unsafe(`
        CREATE OR REPLACE FUNCTION age_years(p_birth date, p_on date DEFAULT CURRENT_DATE)
        RETURNS int LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
          SELECT date_part('year', age(p_on, p_birth))::int + 0;
        $$`);
        return drift(tx);
      });
      expect(changed).toEqual([
        "age_years changed: update discovery_candidates' inlined copy (migration 0341) to match, then re-pin",
      ]);
    });

    test('the two indexes exist with their columns, and a second run keeps them', async () => {
      const found = await rolledBack(async (tx) => {
        await tx.unsafe(MIGRATION);
        return tx<{ name: string; def: string }[]>`
        SELECT indexname AS name, indexdef AS def FROM pg_indexes
         WHERE schemaname = 'public'
           AND indexname IN ('idx_pair_cooldowns_other', 'idx_profile_answers_option')
         ORDER BY indexname`;
      });
      expect(found.map((row) => ({ ...row }))).toEqual([
        {
          name: 'idx_pair_cooldowns_other',
          def: 'CREATE INDEX idx_pair_cooldowns_other ON public.pair_cooldowns USING btree (other_id, user_id) INCLUDE (until)',
        },
        {
          name: 'idx_profile_answers_option',
          def: 'CREATE INDEX idx_profile_answers_option ON public.profile_answers USING btree (option_id, user_id)',
        },
      ]);
    });

    test('the band expression picks the band the old subquery picked, at and around every edge', async () => {
      // The old: the first band at or above km. The new: width_bucket over ceil(km) - 1, none past
      // the last band. Whole, fractional and boundary distances, against the seed bands and others.
      const rows = await owner<
        { km: number; bands: number[]; was: number | null; now: number | null }[]
      >`
      SELECT km, bands,
             (SELECT min(i) FROM generate_subscripts(bands, 1) i WHERE km <= bands[i]) AS was,
             NULLIF(width_bucket(ceil(km)::integer - 1, bands) + 1, cardinality(bands) + 1) AS now
        FROM unnest(ARRAY[0, 1e-9, 0.5, 1.999999, 2, 2.000001, 4.5, 5, 5.0000001, 24.99, 25, 25.01,
                          99.9999, 100, 100.0000001, 100.5, 101, 499.5, 1000, 20037.5]::float8[]) km,
             unnest(ARRAY['{2,5,10,25,50,100}', '{1}', '{3,7}', '{100,500}']::text[]) b,
             LATERAL (SELECT b::integer[] AS bands) x`;
      expect(rows).toHaveLength(80);
      expect(rows.filter((row) => row.was !== row.now)).toEqual([]);
      // Positive control: past the last band is none, and an edge is its own band.
      expect(rows.find((row) => row.km === 100.5 && row.bands.length === 6)?.now).toBeNull();
      expect(rows.find((row) => row.km === 25 && row.bands.length === 6)?.now).toBe(4);
    });
  },
);
