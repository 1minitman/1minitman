import { afterAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0338_deck_recheck.sql (P-1160, TRX-934): deck_recheck() applies to a set of ids
// exactly the exclusions of discovery_candidates() (0333). Inside one owner transaction that is
// always rolled back, next to the fixture set of change-set-0333.test.ts (viewers of every kind,
// candidates differing in every fact rule 12 reads, every relation between the two, and a crowd
// that makes some pools larger than the deck's 50), the 0333 body is created again as a test-only
// function with its 50 limit lifted, discovery_candidates_all(), so it returns the whole pool. For
// every viewer, tab and deal-breaker flag, deck_recheck(viewer, tab, every fixture id, flag), in
// pages of 50 (its cap), must return the same set of ids; the real discovery_candidates() (50 at
// most) must return a subset of it. Control candidates prove each rule matters in the fixtures. The
// members sit at a random spot near the South Pole, in test-only countries (QR, QS, QT), so no
// other run's rows are near them.
const urls = {
  api: process.env.DATABASE_URL,
  worker: process.env.WORKER_DATABASE_URL,
  migration: process.env.DATABASE_MIGRATION_URL,
};
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });
const MIGRATIONS = join(import.meta.dir, '..', 'migrations');
const MIGRATION = readFileSync(join(MIGRATIONS, '0338_deck_recheck.sql'), 'utf8');
const SIGNATURE = 'deck_recheck(uuid, text, uuid[], boolean)';

/** discovery_candidates() as 0333 defines it, renamed discovery_candidates_all(), no 50 limit. */
const LIMIT = 'LEAST(GREATEST(COALESCE(p_limit, 50), 0), 50)';
const unlimitedBody = () => {
  const text = readFileSync(join(MIGRATIONS, '0333_deck_query_rewrite.sql'), 'utf8');
  const head = 'CREATE OR REPLACE FUNCTION discovery_candidates(';
  const start = text.indexOf(head);
  const end = text.indexOf('END $$;', start) + 'END $$;'.length;
  return text
    .slice(start, end)
    .replace(head, 'CREATE OR REPLACE FUNCTION discovery_candidates_all(')
    .replace(LIMIT, 'GREATEST(COALESCE(p_limit, 50), 0)');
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
const LAT = -80 - Math.random() * 4;
const LON = -170 + Math.random() * 340;
const point = (km: number | null) =>
  km === null ? null : `SRID=4326;POINT(${LON} ${LAT + km * 0.009})`;
const HOME = 'QR';
const ABROAD = 'QS';
const ELSEWHERE = 'QT';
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
const FLAGS = [false, true, null];
const TABS = ['for_you', 'international'];

describe.skipIf(!ready)(
  "0338 · deck_recheck(), the deck's exclusions on a cached page (P-1160)",
  () => {
    test('0333 is the body deck_recheck() mirrors, and the 50 limit is the one lifted', () => {
      const text = readFileSync(join(MIGRATIONS, '0333_deck_query_rewrite.sql'), 'utf8');
      expect(text.split(LIMIT)).toHaveLength(2);
      expect(unlimitedBody()).not.toContain(LIMIT);
      expect(unlimitedBody()).toContain('FUNCTION discovery_candidates_all(');
    });

    test('deck_recheck() over every fixture id returns exactly the pool of discovery_candidates(), for every viewer, tab and deal-breaker flag', async () => {
      const result = await rolledBack(async (tx) => {
        // Applied again here, so this run checks the file on disk.
        await tx.unsafe(MIGRATION);
        await tx.unsafe(unlimitedBody());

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
        VALUES (${user}, 'faith', ${action}::consent_action_t, '1.0', 'P1160',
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
          VALUES (${`p1160-${randomUUID()}@example.test`}, 'Synthetic', ${role}::member_role_t,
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
        VALUES (${`p1160-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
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
               (${viewers.week!}, ${sets.b}, true), (${viewers.noPrefs!}, ${sets.a}, true)`;
        await tx`
        INSERT INTO partner_preference_options (user_id, option_id, set_key)
        SELECT v.id, o.id, o.set_key
          FROM options o
          JOIN (VALUES (${viewers.narrow!}::uuid, ${sets.a}, 'a1'), (${viewers.narrow!}::uuid, ${sets.a}, 'a3'),
                       (${viewers.narrow!}::uuid, ${sets.b}, 'b2'), (${viewers.wide!}::uuid, ${sets.faith}, 'f1'),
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

        // verified only: the floor viewer asks for it; floorIn's unverified twin is out.
        const floorUnverified = await person({
          gender: 'man',
          interestedIn: 'both',
          age: 40,
          km: 1.5,
          intention: 'friends',
          country: HOME,
          role: 'BASIC',
          verified: false,
        });
        // Controls for the three rules read from the candidate's own rows: each a twin of `ok`.
        const theirAgeRange = await twin();
        const theirShowMe = await twin();
        const theirCooldown = await twin();
        const theirLapsedCooldown = await twin();
        for (const [id, showMe, ageMin] of [
          [theirAgeRange, 'women', 35],
          [theirShowMe, 'men', 18],
        ] as const) {
          await tx`
          INSERT INTO partner_preferences (user_id, show_me, age_min, age_max, max_distance_km,
                                           intentions, verified_only, active_this_week)
          VALUES (${id}, ${showMe}::interest_t, ${ageMin}, 60, 50,
                  ${`{${INTENTIONS.join(',')}}`}::intention_t[], false, false)`;
        }
        await cooldown(theirCooldown, v, true);
        await cooldown(theirLapsedCooldown, v, false);
        // A crowd every open viewer sees, so some pools are larger than the deck's 50.
        const crowd: string[] = [];
        for (let k = 0; k < 60; k += 1) {
          crowd.push(
            await person({
              gender: k % 2 === 0 ? 'woman' : 'man',
              interestedIn: 'both',
              age: 30 + (k % 10),
              km: 2 + (k % 7),
              intention: INTENTIONS[k % 5]!,
              country: k % 3 === 0 ? ABROAD : HOME,
              role: 'ACTIVE',
            }),
          );
        }

        const everyone = [
          ...Object.values(viewers),
          ...pool,
          ...Object.values(controls),
          floorIn,
          floorOut,
          floorUnverified,
          theirAgeRange,
          theirShowMe,
          theirCooldown,
          theirLapsedCooldown,
          ...crowd,
        ];

        const asViewer = async <T>(viewer: string, run: (sp: Tx) => Promise<T>) => {
          try {
            return await tx.savepoint(async (sp) => {
              await sp`SELECT set_config('app.user_id', ${viewer}, true)`;
              return await run(sp);
            });
          } catch (error) {
            return String((error as { code?: string }).code ?? error);
          }
        };
        const sorted = (rows: readonly { id: string }[]) => rows.map((row) => row.id).sort();
        const pool_ = (fn: string, viewer: string, tab: string, flag: boolean | null) =>
          asViewer(viewer, async (sp) =>
            sorted(
              await sp.unsafe<{ id: string }[]>(
                `SELECT user_id::text AS id FROM ${fn}($1::uuid, $2::text, 100000, $3::boolean)`,
                [viewer, tab, flag],
              ),
            ),
          );
        // A call takes at most 50 ids (a deck list), so every fixture id goes in pages of 50.
        const recheck = (
          viewer: string,
          tab: string,
          flag: boolean | null,
          list: string[] = everyone,
        ) =>
          asViewer(viewer, async (sp) => {
            const rows: { id: string }[] = [];
            for (let at = 0; at === 0 || at < list.length; at += 50) {
              rows.push(
                ...(await sp<{ id: string }[]>`
                  SELECT id::text AS id
                    FROM deck_recheck(${viewer}::uuid, ${tab},
                                      ${`{${list.slice(at, at + 50).join(',')}}`}::uuid[],
                                      ${flag}) AS id`),
              );
            }
            return sorted(rows);
          });

        const mismatches: string[] = [];
        const notSubset: string[] = [];
        let compared = 0;
        let nonEmpty = 0;
        let rowsSeen = 0;
        let overFifty = 0;
        const answers: Record<string, string[] | string> = {};
        for (const [name, viewer] of Object.entries(viewers)) {
          for (const tab of [...TABS, 'nearby']) {
            for (const flag of FLAGS) {
              const expected = await pool_('discovery_candidates_all', viewer, tab, flag);
              const got = await recheck(viewer, tab, flag);
              const real = await pool_('discovery_candidates', viewer, tab, flag);
              const key = `${name}/${tab}/${flag}`;
              compared += 1;
              if (JSON.stringify(expected) !== JSON.stringify(got)) mismatches.push(key);
              if (Array.isArray(real) && Array.isArray(got)) {
                if (real.some((id) => !got.includes(id))) notSubset.push(key);
                if (got.length > real.length) overFifty += 1;
              } else if (real !== got) notSubset.push(key);
              answers[key] = got;
              if (Array.isArray(got) && got.length > 0) {
                nonEmpty += 1;
                rowsSeen += got.length;
              }
            }
          }
        }

        // Asked for another member: refused, as discovery_candidates() refuses.
        const refused = await asViewer(viewers.wide!, (sp) =>
          sp`SELECT * FROM deck_recheck(${v}::uuid, 'for_you', ${`{${controls.ok}}`}::uuid[], false)`.then(
            () => 'ok',
          ),
        );
        // A duplicated id comes back once; an empty or NULL list gives nothing.
        const twice = await recheck(v, 'for_you', false, [controls.ok, controls.ok]);
        const empty = await recheck(v, 'for_you', false, []);
        const none = await asViewer(v, async (sp) =>
          sorted(
            await sp<{ id: string }[]>`
            SELECT id::text AS id FROM deck_recheck(${v}::uuid, 'for_you', NULL, false) AS id`,
          ),
        );

        return {
          mismatches,
          notSubset,
          compared,
          nonEmpty,
          rowsSeen,
          overFifty,
          refused,
          twice,
          empty,
          none,
          narrow: answers['narrow/for_you/false'] as string[],
          floor: answers['floor/for_you/false'] as string[],
          nearby: answers['narrow/nearby/false'],
          noProfile: answers['noProfile/for_you/false'],
          narrowViewer: v,
          controls: {
            ...controls,
            theirAgeRange,
            theirShowMe,
            theirCooldown,
            theirLapsedCooldown,
          },
          floorIn,
          floorOut,
          floorUnverified,
        };
      });

      // Every combination compared, none differing, and the comparisons were not empty ones.
      expect(result.mismatches).toEqual([]);
      expect(result.notSubset).toEqual([]);
      expect(result.compared).toBe(7 * 3 * FLAGS.length);
      expect(result.nonEmpty).toBeGreaterThan(25);
      expect(result.rowsSeen).toBeGreaterThan(600);
      // Some pools are larger than the 50 the deck lists, so the lifted limit is what is compared.
      expect(result.overFifty).toBeGreaterThan(0);
      expect(result.refused).toBe('42501');
      expect(result.nearby).toBe('22023');
      expect(result.noProfile).toEqual([]);
      expect(result.twice).toEqual([result.controls.ok]);
      expect(result.empty).toEqual([]);
      expect(result.none).toEqual([]);

      // Positive controls: each rule matters here.
      const c = result.controls;
      const list = result.narrow;
      expect({
        self: list.includes(result.narrowViewer),
        ok: list.includes(c.ok),
        incognitoLiked: list.includes(c.incognitoLiked),
        theirLapsedCooldown: list.includes(c.theirLapsedCooldown),
        blockedByViewer: list.includes(c.blockedByViewer),
        blockedViewer: list.includes(c.blockedViewer),
        liked: list.includes(c.liked),
        incognito: list.includes(c.incognito),
        restricted: list.includes(c.restricted),
        theirAgeRange: list.includes(c.theirAgeRange),
        theirShowMe: list.includes(c.theirShowMe),
        theirCooldown: list.includes(c.theirCooldown),
      }).toEqual({
        self: false,
        ok: true,
        incognitoLiked: true,
        theirLapsedCooldown: true,
        blockedByViewer: false,
        blockedViewer: false,
        liked: false,
        incognito: false,
        restricted: false,
        theirAgeRange: false,
        theirShowMe: false,
        theirCooldown: false,
      });
      expect([
        result.floor.includes(result.floorIn),
        result.floor.includes(result.floorOut),
        result.floor.includes(result.floorUnverified),
      ]).toEqual([true, false, false]);
    }, 300_000);

    test('the function: signature, set of ids, definer, stable, search_path, and EXECUTE for app_api only', async () => {
      const [shape] = await owner<Record<string, unknown>[]>`
      SELECT pg_get_function_arguments(p.oid) AS args, pg_get_function_result(p.oid) AS result,
             p.prosecdef AS definer, p.provolatile AS volatility, p.proconfig AS config,
             l.lanname AS language
        FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = ${SIGNATURE}::regprocedure`;
      expect({ ...shape }).toEqual({
        args: 'p_viewer uuid, p_tab text, p_ids uuid[], p_dealbreakers boolean',
        result: 'SETOF uuid',
        definer: true,
        volatility: 's',
        config: ['search_path=public, pg_temp'],
        language: 'plpgsql',
      });
      const [acl] = await owner<Record<string, boolean>[]>`
      SELECT has_function_privilege('app_api', ${SIGNATURE}, 'EXECUTE') AS app_api,
             has_function_privilege('app_worker', ${SIGNATURE}, 'EXECUTE') AS app_worker,
             has_function_privilege('app_admin_api', ${SIGNATURE}, 'EXECUTE') AS app_admin_api,
             EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) x
                      WHERE p.oid = ${SIGNATURE}::regprocedure AND x.grantee = 0) AS public`;
      expect({ ...acl }).toEqual({
        app_api: true,
        app_worker: false,
        app_admin_api: false,
        public: false,
      });
    });

    test('the 0007 actor guard: another viewer is refused, the caller and an owner session with no member are served', async () => {
      const outcome = await rolledBack(async (tx) => {
        const [a] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, role, status, last_active_at)
        VALUES (${`p1160-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
        RETURNING id::text AS id`;
        const [b] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, role, status, last_active_at)
        VALUES (${`p1160-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
        RETURNING id::text AS id`;
        const call = (as: string | null, viewer: string) =>
          tx
            .savepoint(async (sp) => {
              if (as) await sp`SELECT set_config('app.user_id', ${as}, true)`;
              await sp`SELECT * FROM deck_recheck(${viewer}::uuid, 'for_you', ${`{${b!.id}}`}::uuid[], false)`;
              return 'ok';
            })
            .catch((error: { code?: string }) => error.code ?? 'error');
        return {
          other: await call(b!.id, a!.id),
          self: await call(a!.id, a!.id),
          owner: await call(null, a!.id),
        };
      });
      expect(outcome).toEqual({ other: '42501', self: 'ok', owner: 'ok' });
    });

    test('the member API login is refused for another viewer (42501) and served for itself', async () => {
      const api = postgres(urls.api ?? '', { max: 1, onnotice: () => {} });
      try {
        const viewer = randomUUID();
        const other = randomUUID();
        const call = (as: string | null) =>
          api
            .begin(async (tx) => {
              if (as) await tx`SELECT set_config('app.user_id', ${as}, true)`;
              await tx`SELECT * FROM deck_recheck(${viewer}::uuid, 'for_you', '{}'::uuid[], false)`;
              return 'ok';
            })
            .catch((error: { code?: string }) => error.code ?? 'error');
        expect({
          other: await call(other),
          self: await call(viewer),
          none: await call(null),
        }).toEqual({
          other: '42501',
          self: 'ok',
          none: '42501',
        });
      } finally {
        await api.end();
      }
    });

    test('at most 50 ids, a deck list (DECK_CACHE_SIZE): 50 are checked, 51 are refused (22023), none gives no rows', async () => {
      const outcome = await rolledBack(async (tx) => {
        const [viewer] = await tx<{ id: string }[]>`
        INSERT INTO users (email, first_name, role, status, last_active_at)
        VALUES (${`p1160-${randomUUID()}@example.test`}, 'Synthetic', 'BASIC', 'active', now())
        RETURNING id::text AS id`;
        await tx`
        INSERT INTO profiles (user_id, nickname, birth_date, gender, interested_in, intention,
                              location, country)
        VALUES (${viewer!.id}, 'Cap viewer', current_date - interval '30 years', 'woman', 'men',
                'long_term', ${point(0)}::geography, 'NG')`;
        await tx`SELECT set_config('app.user_id', ${viewer!.id}, true)`;
        const call = (list: string | null) =>
          tx
            .savepoint(async (sp) => {
              const rows = await sp`
              SELECT id FROM deck_recheck(${viewer!.id}::uuid, 'for_you', ${list}::uuid[], false) AS id`;
              return rows.length;
            })
            .catch((error: { code?: string }) => error.code ?? 'error');
        const ids = (n: number) => `{${Array.from({ length: n }, () => randomUUID()).join(',')}}`;
        return {
          fifty: await call(ids(50)),
          fiftyOne: await call(ids(51)),
          empty: await call('{}'),
          none: await call(null),
        };
      });
      expect(outcome).toEqual({ fifty: 0, fiftyOne: '22023', empty: 0, none: 0 });
    });

    test('a second run changes nothing: the definition and its grants stay', async () => {
      const after = await rolledBack(async (tx) => {
        const state = () => tx<{ def: string; acl: string | null }[]>`
        SELECT md5(pg_get_functiondef(p.oid)) AS def, p.proacl::text AS acl FROM pg_proc p
         WHERE p.proname = 'deck_recheck' AND p.pronamespace = 'public'::regnamespace`;
        // Applied first, as 0333's and 0341's proofs do: 0383 (P-1441) later redefines
        // deck_recheck(), so the state a second run must keep is this file's own.
        await tx.unsafe(MIGRATION);
        const before = [...(await state())];
        await tx.unsafe(MIGRATION);
        const once = [...(await state())];
        await tx.unsafe(MIGRATION);
        return { before, once, twice: [...(await state())] };
      });
      expect(after.once).toEqual(after.before);
      expect(after.twice).toEqual(after.before);
      expect(after.before).toHaveLength(1);
    });
  },
);
