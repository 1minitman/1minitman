import { assertAppEnv, createDatabase, withMemberTx, type Database } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { parseArgs } from 'node:util';
import { loadEnv } from '../config/env';
import {
  FINAL_ONBOARDING_STEP,
  ONBOARDING_STEPS,
  openSession,
  setupTx,
} from '../modules/member-identity';
import {
  appEnvRefusal,
  isExampleTestAddress,
  nonLocalDatabase,
  reportedEnvRefusal,
} from './local-only';

// A developer tool, local only (MOD-00-DEV-followup-local-member-seed, P-0667, TRX-447): writes a
// synthetic member to the local database and opens a session for it, so a simulator can be
// signed in without e-mail or SMS delivery.
//
//   pnpm --filter @1minitman/api member:dev-seed [--email dev.member@example.test]
//                                                [--status active|onboarding] [--step 3..10]
//
// It refuses unless APP_ENV=local, the member database URL names this machine, the database
// itself reports a local app_env(), and the address is under @example.test. It never reads or
// writes anything else.
//
// It prints one line on stdout, the session link `oneminitman://dev-session?rt=<refresh token>`,
// and writes the token nowhere else: no file, no log, and no ready-made command with the token in
// it (a pasted command would keep the token in the shell's history). A development build of the
// app with APP_ENV=local takes the link (`src/dev/session-handoff.ts`); a release build has no
// such handler.

export const DEFAULT_EMAIL = 'dev.member@example.test';

/** Everything the seeded member says about themself is visibly made up (the repo is public). */
const FIRST_NAME = 'Dev';
const LAST_NAME = 'Member';
const NICKNAME = 'DevMember';
/** Lagos, the launch city, so the location step and discovery have somewhere to look. */
const LAGOS = { latitude: 6.5244, longitude: 3.3792 };
const SEEDED_AGE_YEARS = 30;

/** The app's scheme (`app.config.ts`) and the dev-only path the app's handler takes. */
export const handoffLink = (refreshToken: string) =>
  `oneminitman://dev-session?rt=${encodeURIComponent(refreshToken)}`;

const USAGE =
  'usage: member:dev-seed [--email <address>@example.test] [--status active|onboarding] [--step 3..10]';

export type SeedStatus = 'active' | 'onboarding';

/** The first onboarding step that has a session (E3; E1 and E2 come before the account). */
const FIRST_SESSION_STEP = ONBOARDING_STEPS.name;

class Refusal extends Error {}

/** A birth date `years` before `now`, as `YYYY-MM-DD` (relative, so it never ages out). */
export const birthDateYearsBefore = (now: Date, years: number) => {
  const day = new Date(now);
  day.setUTCFullYear(day.getUTCFullYear() - years);
  return day.toISOString().slice(0, 10);
};

/** Who a seeded member is; the defaults are P-0667's member. Candidates (P-0973) differ. */
export interface SeedIdentity {
  firstName: string;
  lastName: string;
  nickname: string;
  gender: 'man' | 'woman';
  interestedIn: 'men' | 'women' | 'both';
}

export const DEFAULT_IDENTITY: SeedIdentity = {
  firstName: FIRST_NAME,
  lastName: LAST_NAME,
  nickname: NICKNAME,
  gender: 'man',
  interestedIn: 'women',
};

export interface SeededMember {
  memberId: string;
  status: SeedStatus;
  step: number | null;
  reused: boolean;
  refreshToken: string;
}

/**
 * Writes the member (or reuses one with the same address and status) and opens a new session.
 *
 * - `active`: every onboarding answer, a profile in Lagos, then `complete_onboarding()`, the one
 *   guarded path to `active` (P-0459).
 * - `onboarding` at step N: the answers of the steps before N, as the onboarding API would have
 *   left them: the name from E3, the birth date, gender and interest in the draft (C1–C3), and
 *   the profile from C4. No password is set (E5): the seed's session is how this member signs in.
 *   No consents are recorded: they cite published legal documents, which a local database may
 *   not have.
 */
export const seedMember = async (
  database: Database,
  input: { email: string; status: SeedStatus; step: number; now: Date; identity?: SeedIdentity },
): Promise<SeededMember> => {
  const who = input.identity ?? DEFAULT_IDENTITY;
  const [existing] = await database.db.execute<{
    id: string;
    status: string;
    onboarding_step: number;
  }>(sql`
    SELECT id::text AS id, status::text AS status, onboarding_step
      FROM users WHERE id = member_id_by_email(${input.email}) AND deleted_at IS NULL`);
  if (existing && existing.status !== input.status) {
    throw new Refusal(
      `${input.email} is already ${existing.status}; pass another --email for a ${input.status} member`,
    );
  }
  const [fresh] = existing
    ? [{ id: existing.id }]
    : await database.db.execute<{ id: string }>(sql`SELECT uuid_v7()::text AS id`);
  const memberId = fresh!.id;
  const step = input.status === 'active' ? FINAL_ONBOARDING_STEP : input.step;
  const birthDate = birthDateYearsBefore(input.now, SEEDED_AGE_YEARS);

  const refreshToken = await withMemberTx(database, memberId, async (tx) => {
    if (!existing) {
      await tx.execute(sql`
        INSERT INTO users (id, email, email_verified_at, status, onboarding_step, signup_path,
                           locale)
        VALUES (${memberId}::uuid, ${input.email}, now(), 'onboarding', ${FIRST_SESSION_STEP},
                'email', 'en')`);
      if (step > ONBOARDING_STEPS.name) {
        await tx.execute(sql`
          UPDATE users SET first_name = ${who.firstName}, last_name = ${who.lastName}
           WHERE id = ${memberId}::uuid`);
      }
      if (step > ONBOARDING_STEPS.intention) {
        await tx.execute(sql`
          INSERT INTO profiles (user_id, nickname, nickname_is_default, birth_date, gender,
                                interested_in, intention)
          VALUES (${memberId}::uuid, ${who.nickname}, false, ${birthDate}::date, ${who.gender},
                  ${who.interestedIn}, 'long_term')`);
        // The location step (C5) is an update of the profile C4 created, saved by the same store
        // as `PUT /v1/me/location`: the nearest city, profiles.country and users.country (P-0949),
        // so GET /v1/me and GD2 read the member's country as they would in the app (P-0948).
        if (step > ONBOARDING_STEPS.intention + 1) {
          const setup = setupTx(tx, memberId);
          const city = await setup.nearestCity(LAGOS.latitude, LAGOS.longitude);
          await setup.saveLocation({ source: 'gps', point: LAGOS, preciseOk: false, city });
        }
      } else {
        const draft: Record<string, string> = {};
        if (step > ONBOARDING_STEPS.birth_date) {
          draft.birth_date = birthDate;
          draft.birth_date_locked_at = input.now.toISOString();
        }
        if (step > ONBOARDING_STEPS.gender) draft.gender = who.gender;
        if (step > ONBOARDING_STEPS.interested_in) draft.interested_in = who.interestedIn;
        if (Object.keys(draft).length > 0) {
          await tx.execute(sql`
            UPDATE users SET onboarding_draft = ${JSON.stringify(draft)}::jsonb
             WHERE id = ${memberId}::uuid`);
        }
      }
      // The step moves last, as each answer's save does after it (ck_users_name_onboarding).
      if (step > FIRST_SESSION_STEP) {
        await tx.execute(sql`
          UPDATE users SET onboarding_step = ${step} WHERE id = ${memberId}::uuid`);
      }
      if (input.status === 'active') {
        await tx.execute(sql`SELECT complete_onboarding(${memberId}::uuid)`);
      }
    }
    const opened = await openSession(tx, { memberId, authMethod: 'password', clientKind: 'app' });
    return opened.refresh.token;
  });

  return {
    memberId,
    status: input.status,
    step: input.status === 'onboarding' ? (existing?.onboarding_step ?? step) : null,
    reused: Boolean(existing),
    refreshToken,
  };
};

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const consoleIo: Io = { out: console.log, err: console.error };

/** The whole command; returns the exit code (0 done, 1 refused, 2 wrong arguments). */
export const runDevMemberSeed = async (
  argv: string[],
  source: Record<string, string | undefined> = process.env,
  io: Io = consoleIo,
  now: () => Date = () => new Date(),
  /** What the database reports from `app_env()`; tests stand in for a hosted one. */
  reportedEnv: (database: Database) => Promise<string> = assertAppEnv,
): Promise<number> => {
  let values: { email?: string; status?: string; step?: string };
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        email: { type: 'string', default: DEFAULT_EMAIL },
        status: { type: 'string', default: 'active' },
        step: { type: 'string' },
      },
      strict: true,
    }));
  } catch (error) {
    io.err(`${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const email = values.email?.trim() ?? '';
  if (!isExampleTestAddress(email)) {
    io.err(`refused: ${email || 'no --email'} is not an @example.test address\n${USAGE}`);
    return 2;
  }
  const status = values.status;
  if (status !== 'active' && status !== 'onboarding') {
    io.err(`refused: --status must be active or onboarding\n${USAGE}`);
    return 2;
  }
  let step: number = FIRST_SESSION_STEP;
  if (values.step !== undefined) {
    step = Number(values.step);
    if (
      status !== 'onboarding' ||
      !/^\d+$/.test(values.step) ||
      step < FIRST_SESSION_STEP ||
      step > FINAL_ONBOARDING_STEP
    ) {
      io.err(
        `refused: --step takes ${FIRST_SESSION_STEP}..${FINAL_ONBOARDING_STEP}, with --status onboarding only\n${USAGE}`,
      );
      return 2;
    }
  }

  const envRefusal = appEnvRefusal(source.APP_ENV);
  if (envRefusal) {
    io.err(envRefusal);
    return 1;
  }
  let env: ReturnType<typeof loadEnv>;
  try {
    env = loadEnv(source);
  } catch (error) {
    io.err((error as Error).message);
    return 1;
  }
  const remote = nonLocalDatabase(env.DATABASE_URL, 'DATABASE_URL');
  if (remote) {
    io.err(`refused: ${remote}`);
    return 1;
  }

  const database = createDatabase({
    url: env.DATABASE_URL,
    surface: 'member',
    appEnv: env.APP_ENV,
    max: 1,
    applicationName: 'dev-member-seed',
  });
  try {
    const refusal = reportedEnvRefusal(await reportedEnv(database));
    if (refusal) {
      io.err(refusal);
      return 1;
    }
    const seeded = await seedMember(database, { email, status, step, now: now() });
    io.out(handoffLink(seeded.refreshToken));
    io.err(
      `${seeded.reused ? 'Reused' : 'Created'} ${email}: ${seeded.status}` +
        (seeded.step === null ? '' : `, onboarding step ${seeded.step}`) +
        '. A new session is open; the line above signs a development build in (APP_ENV=local).',
    );
    io.err(
      'Copy it, then: xcrun simctl openurl booted "$(pbpaste)"  (Android: adb shell am start -a android.intent.action.VIEW -d "$(pbpaste)")',
    );
    return 0;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    io.err(`refused: ${error.message}`);
    return 1;
  } finally {
    await database.close();
  }
};

if (import.meta.main) process.exit(await runDevMemberSeed(Bun.argv.slice(2)));
