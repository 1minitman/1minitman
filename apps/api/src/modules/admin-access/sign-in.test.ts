import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { createDatabase, withAdminTx, type Database } from '@1minitman/db';
import {
  adminAuditLog,
  adminRolePermissions,
  adminRoles,
  adminUserRoles,
  adminLoginAttempts,
  adminMfaFactors,
  adminRecoveryCodes,
  adminSecurityAlerts,
  adminSessions,
  adminUsers,
} from '@1minitman/db/schema';
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import * as passwordHashing from '../../platform/passwords/hash';
import { randomBytes } from 'node:crypto';
import { createApp } from '../../app';
import {
  createAdminStreamHub,
  createMemoryRelay,
  type AdminStreamHub,
} from '../../platform/realtime';
import { createAdminGuards } from '../../platform/auth';
import { createFieldCipher, localMasterKeySource } from '../../platform/crypto';
import {
  createMemoryIdempotencyStore,
  WITHHELD_REPLAY_DETAIL,
  type StoredResponse,
} from '../../platform/idempotency';
import { testAppDeps } from '../../platform/observability/test-support';
import { dummyPasswordHash, hashPassword, verifyPassword } from '../../platform/passwords';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { newRecoveryCodes } from './domain/recovery-codes';
import { createOwnAccountRepository } from './infrastructure/account-repository';
import { softwareAuthenticator } from './software-authenticator.test-support';
import { base32Decode, generateTotpSecret, totpCode, totpStep } from './domain/totp';
import {
  SESSION_REVOKED_EVENT,
  createAdminAccess,
  createMemorySignInState,
  createPasskeyVerifier,
  newInviteToken,
  PASSWORD_STEP_FLOOR_MS,
  TOTP_SECRET_COLUMN,
} from './index';

const url = process.env.ADMIN_DATABASE_URL;
const PASSWORD = 'a long synthetic passphrase';
const ORIGIN = 'http://localhost:5173';
/** The breached list, faked: one known-breached password; the range API is tested in 04a. */
const BREACHED = 'a breached synthetic passphrase';
const breach = { isBreached: (p: string) => Promise.resolve(p === BREACHED) };
const FLOOR_MS = PASSWORD_STEP_FLOOR_MS;
/** Rule 8's timing: alternating rounds of one request per path (P-0914). */
const ROUNDS = 15;
/**
 * P-1218 (TRX-992): back-to-back pairs (one request per path) in each round; the round's gap is
 * their median. A leak moves every pair the same way, so it moves the median by all of it, while
 * one pair caught by a load spike no longer decides a round. Measured under load on the recorded
 * per-pair gaps (P-1218): three pairs a round kept the bound at BOUND_MS and no run too noisy,
 * where one pair a round widened it to 19–30 ms and ran too noisy in 6 of 45; and it caught a
 * seeded 20 ms leak in 15 of 22 runs, against 45 of 90 with one pair.
 */
const PAIRS_PER_ROUND = 3;
/** Rounds whose gap must fall on one side for a large median gap to count as a leak. */
const SAME_SIDE = 12;
/** The median gap, outside the hash and the floor's wait, that counts as a leak (P-0914). */
const BOUND_MS = 15;
/**
 * P-1100 (TRX-874): how far past the rounds' own noise a gap must be, in median absolute
 * deviations of the per-round gaps. On a quiet machine the noise is a few ms and BOUND_MS stands;
 * on a loaded runner the bound widens with the noise that run measured, never below BOUND_MS.
 */
const NOISE_MADS = 3;
/**
 * P-1100 (review): the most the bound may widen to. A run whose noise asks for more cannot rule a
 * leak of that size out, so it is measured again (MEASURE_TRIES in all) and, if still too noisy,
 * fails as too noisy rather than passing.
 */
const MAX_BOUND_MS = 40;
const MEASURE_TRIES = 3;
/** P-1100: the median absolute deviation of `xs` around their median. */
const madOf = (xs: number[]) => {
  const sorted = [...xs].sort((x, y) => x - y);
  const mid = sorted[Math.floor(sorted.length / 2)]!;
  const deviations = xs.map((x) => Math.abs(x - mid)).sort((x, y) => x - y);
  return deviations[Math.floor(deviations.length / 2)]!;
};
/**
 * P-1100: rule 8's leak test over per-round gaps: a median gap past the bound, on the same side
 * in at least SAME_SIDE of the rounds. The bound is BOUND_MS, or NOISE_MADS times the rounds'
 * own spread if that is larger: noise moves the gap either way from one round to the next, while
 * extra work on one path moves it the same way in every round.
 */
const leakIn = (gaps: number[]) => {
  const sorted = [...gaps].sort((x, y) => x - y);
  const gap = sorted[Math.floor(sorted.length / 2)]!;
  const sameSide = Math.max(gaps.filter((g) => g > 0).length, gaps.filter((g) => g < 0).length);
  const wanted = Math.max(BOUND_MS, NOISE_MADS * madOf(gaps));
  const tooNoisy = wanted > MAX_BOUND_MS;
  const boundMs = Math.min(wanted, MAX_BOUND_MS);
  const leak = Math.abs(gap) >= boundMs && sameSide >= SAME_SIDE;
  return { leak, tooNoisy, gap, sameSide, boundMs };
};
/**
 * The time one password step may take in a test: the floor, or the argon2 check when that is
 * longer. With all eight cores saturated the check took up to 3.5 s (P-0200); a test that signs
 * in several times takes this per password step as its ceiling, not the 5 s default for all.
 */
const PASSWORD_STEP_CEILING_MS = 3_500;
/** Password checks done so far: rule 8 is proved by counting, not only by timing. */
let passwordChecks = 0;
/** Time spent inside the password verifier so far, and the hashes it was given. */
let passwordCheckMs = 0;
const hashesChecked: string[] = [];

/** One argon2 hash of the test password for every fixture in this file: each hash costs
 * ~130 ms, and no test here tells two records apart by their hash. */
let passwordHashOnce: Promise<string> | undefined;
const sharedPasswordHash = () => (passwordHashOnce ??= hashPassword(PASSWORD));

describe.skipIf(!url)('admin sign-in on PostgreSQL (MOD-01-API-04b, rules 8–12, 15)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let hub: AdminStreamHub;
  let access: ReturnType<typeof createAdminAccess>;
  const run = crypto.randomUUID().slice(0, 8);
  const cipher = createFieldCipher(localMasterKeySource(new Uint8Array(randomBytes(32))));
  const clock = new Date('2026-12-07T10:00:00Z');
  /** Every response the API kept for replay, as it was handed to the store. */
  const keptResponses: { key: string; response: StoredResponse }[] = [];
  /** The fingerprint each keyed request was claimed with, by store key. */
  const claimedPrints = new Map<string, string>();
  /** The sign-in state, with a hook that runs once in the middle of the next TOTP check. */
  const signInState = createMemorySignInState();
  let duringFactorCheck: (() => Promise<void>) | undefined;
  /** Runs once, right after the next password of a sign-in has been found right. */
  let afterPasswordCheck: (() => Promise<void>) | undefined;
  const idempotencyStore = createMemoryIdempotencyStore();

  const makeAdmin = async (
    label: string,
    options: { status?: 'invited' | 'active' | 'suspended' | 'deactivated'; factor?: boolean } = {},
  ) => {
    const email = `${label}.${run}@1minit.com`;
    const secret = generateTotpSecret();
    const passwordHash = await sharedPasswordHash();
    const ids = await withAdminTx(database, async (tx) => {
      const [user] = await tx
        .insert(adminUsers)
        .values({
          email,
          fullName: 'Synthetic Sign-in Admin',
          displayName: label,
          status: options.status ?? 'active',
          passwordHash,
          passwordSetAt: new Date(),
        })
        .returning({ id: adminUsers.id });
      let factorId: string | null = null;
      if (options.factor !== false) {
        // The secret is bound to its row, so the id is chosen before the insert.
        factorId = crypto.randomUUID();
        await tx.insert(adminMfaFactors).values({
          id: factorId,
          adminId: user!.id,
          kind: 'totp',
          label: 'Phone',
          totpSecretEnc: await cipher.encrypt(TOTP_SECRET_COLUMN, factorId, secret),
          confirmedAt: new Date(),
        });
      }
      return { adminId: user!.id, factorId };
    });
    return { email, secret, ...ids };
  };

  let ip = 0;
  /** Each test uses its own address, so `admin.login` counts never cross tests. */
  const nextIp = () => `192.0.2.${++ip}`;

  const call = (path: string, body: unknown, from: string, cookie?: string) =>
    app.request(`/admin/v1${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': from,
        // A new key per call: the own-account writes need one (GAP-MOD01-19 d); other routes
        // ignore it.
        'idempotency-key': crypto.randomUUID(),
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0]!)
      .filter((c) => !c.endsWith('='))
      .join('; ');

  const signInPassword = (email: string, from: string, password = PASSWORD) =>
    call('/auth/password', { email, password }, from);

  const code = (secret: Uint8Array, offset = 0) => totpCode(secret, totpStep(clock) + offset);

  /**
   * The newest audit row id of an admin, or 0: a mark taken just before a request, so
   * {@link auditSince} returns every row that request wrote for the admin, and nothing else.
   * Each test makes its own admins, so no other request writes rows for them meanwhile.
   */
  const auditMark = async (adminId: string) =>
    (
      await database.db
        .select({ id: adminAuditLog.id })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.adminId, adminId))
        .orderBy(desc(adminAuditLog.id))
        .limit(1)
    )[0]?.id ?? 0;
  /** Every audit action written for the admin after the mark, in the order written. */
  const auditSince = async (adminId: string, mark: number) =>
    (
      await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(and(eq(adminAuditLog.adminId, adminId), gt(adminAuditLog.id, mark)))
        .orderBy(adminAuditLog.id)
    ).map((row) => row.action);

  /**
   * Rule 8's floor (600 ms on every password-step answer) is on only for the tests that set this:
   * the rule-8 and rule-10 tests below. The others sign in through an access built with
   * `passwordFloorMs: 0`, the same in every other way, so a sign-in does not wait the floor.
   */
  let keepFloor = false;
  afterEach(() => {
    keepFloor = false;
  });

  beforeAll(async () => {
    database = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 4 });
    const options = (passwordFloorMs?: number): Parameters<typeof createAdminAccess>[0] => ({
      appEnv: 'local',
      database,
      now: () => clock,
      sessionsEnded: (adminId) =>
        hub.publishToAdmin(adminId, { type: SESSION_REVOKED_EVENT, data: {}, permission: null }),
      signIn: {
        state: {
          ...signInState,
          claimTotpStep: async (factorId, step) => {
            const claimed = await signInState.claimTotpStep(factorId, step);
            const hook = duringFactorCheck;
            duringFactorCheck = undefined;
            if (hook) await hook();
            return claimed;
          },
        },
        cipher,
        passkeys: createPasskeyVerifier(ORIGIN),
        breach,
        verifyPassword: async (password, hash) => {
          passwordChecks += 1;
          hashesChecked.push(hash);
          const started = performance.now();
          const right = await verifyPassword(password, hash);
          passwordCheckMs += performance.now() - started;
          const hook = afterPasswordCheck;
          if (right && hook) {
            afterPasswordCheck = undefined;
            await hook();
          }
          return right;
        },
        ...(passwordFloorMs === undefined ? {} : { passwordFloorMs }),
      },
    });
    // The real wiring: no floor option, so the default floor (rule 8).
    access = createAdminAccess(options());
    const withoutFloor = createAdminAccess(options(0)).signIn!;
    const base = testAppDeps();
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'admin.login',
          scope: 'account_ip',
          maxRequests: 10,
          windowSeconds: 900,
          lockoutSeconds: 1800,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const floored = access.signIn!;
    const signIn: typeof floored = {
      ...floored,
      signIn: (limiter) => (keepFloor ? floored : withoutFloor).signIn(limiter),
    };
    hub = createAdminStreamHub({
      relay: createMemoryRelay(base.logger),
      filter: access.streamFilter,
      logger: base.logger,
      heartbeatMs: 60_000,
    });
    app = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        idempotency: {
          begin: (key, fingerprint, owner, leaseMs) => {
            claimedPrints.set(key, fingerprint);
            return idempotencyStore.begin(key, fingerprint, owner, leaseMs);
          },
          release: (...args) => idempotencyStore.release(...args),
          complete: (key, fingerprint, owner, response, ttlMs) => {
            keptResponses.push({ key, response });
            return idempotencyStore.complete(key, fingerprint, owner, response, ttlMs);
          },
        },
        realtime: { ...base.surfaces.realtime, adminStream: hub },
        rateLimits: { policies, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: {
          readMe: access.readMe,
          signIn,
        },
      },
    });
  });

  /**
   * The custom roles the tests create. They are deleted when the file ends (their grants and
   * assignments first), so the roles table holds only the seeded roles again: a test of the seed
   * lists every role, and a role left behind here would fail it.
   */
  const testRoleIds: string[] = [];

  afterAll(async () => {
    if (testRoleIds.length > 0) {
      await withAdminTx(database, async (tx) => {
        await tx.delete(adminUserRoles).where(inArray(adminUserRoles.roleId, testRoleIds));
        await tx
          .delete(adminRolePermissions)
          .where(inArray(adminRolePermissions.roleId, testRoleIds));
        await tx.delete(adminRoles).where(inArray(adminRoles.id, testRoleIds));
      });
    }
    // Admins that signed in keep their audit rows, which cannot be deleted; their e-mails are
    // unique to this run.
    await database.close();
  });

  test('an unknown e-mail is verified against the dummy hash, a known one against its own (rule 8)', async () => {
    keepFloor = true;
    // Not a timing test: it holds the cause of the equal time. The password step must run the
    // real verifier for an account that does not exist, against the hash kept for that purpose.
    const admin = await makeAdmin('dummy-hash');
    const verify = spyOn(passwordHashing, 'verifyPassword');
    const dummy = spyOn(passwordHashing, 'dummyPasswordHash');
    try {
      const unknown = await signInPassword(`nobody.dummy.${run}@1minit.com`, nextIp(), 'a guess');
      expect(unknown.status).toBe(401);
      expect(dummy).toHaveBeenCalledTimes(1);
      expect(verify).toHaveBeenCalledTimes(1);
      const dummyHash = await (dummy.mock.results[0]!.value as Promise<string>);
      expect(dummyHash).toStartWith('$argon2id$');
      expect(verify.mock.calls[0]).toEqual(['a guess', dummyHash]);
      // The verifier ran to the end and said no: the refusal is not a short cut before it.
      expect(await (verify.mock.results[0]!.value as Promise<boolean>)).toBe(false);

      verify.mockClear();
      dummy.mockClear();
      const wrong = await signInPassword(admin.email, nextIp(), 'a guess');
      expect(wrong.status).toBe(401);
      expect(dummy).not.toHaveBeenCalled();
      expect(verify).toHaveBeenCalledTimes(1);
      expect(verify.mock.calls[0]![0]).toBe('a guess');
      expect(verify.mock.calls[0]![1]).not.toBe(dummyHash);
      expect(verify.mock.calls[0]![1]).toStartWith('$argon2id$');
    } finally {
      verify.mockRestore();
      dummy.mockRestore();
    }
  });

  test('wrong e-mail and wrong password: same answer, same time (rule 8)', async () => {
    keepFloor = true;
    const admins = [await makeAdmin('timing-a'), await makeAdmin('timing-b')];
    // The floor's wait, measured: the floor pads each answer with `Bun.sleep`, so every wait of
    // a request is timed here, with the time it asked for.
    const realSleep = Bun.sleep;
    const waits: { askedMs: number; ms: number }[] = [];
    const sleepSpy = spyOn(Bun, 'sleep').mockImplementation(async (ms) => {
      const started = performance.now();
      await realSleep(ms as number);
      waits.push({ askedMs: Number(ms), ms: performance.now() - started });
    });
    const timed = async (email: string, password?: string) => {
      const checksBefore = passwordChecks;
      const hashMsBefore = passwordCheckMs;
      waits.length = 0;
      const start = performance.now();
      const res = await signInPassword(email, nextIp(), password);
      const ms = performance.now() - start;
      const checks = passwordChecks - checksBefore;
      // The argon2 parameters of the hash checked: `$argon2id$v=19$m=…,t=…,p=…`.
      const params = hashesChecked.at(-1)!.split('$').slice(0, 4).join('$');
      // At most one wait, the floor's, and never longer than the floor asked for.
      expect(waits.length).toBeLessThanOrEqual(1);
      expect(waits.every((w) => w.askedMs > 0 && w.askedMs <= FLOOR_MS)).toBe(true);
      const floorWaitMs = waits.reduce((sum, w) => sum + w.ms, 0);
      // Time spent outside the hash and the floor's wait: the account lookup, the attempt row,
      // the failure count and the answer, the work a path could do more of than the other.
      const hashMs = passwordCheckMs - hashMsBefore;
      return { res, checks, params, ms, restMs: ms - hashMs - floorWaitMs };
    };
    const unknownMs: number[] = [];
    const wrongMs: number[] = [];
    // The server makes the dummy hash at start-up (`main.ts`), before any request; so does this,
    // or the first unknown e-mail would pay for making it (P-0914).
    await dummyPasswordHash();
    type Problem = Record<string, unknown>;
    let first: { a: Problem; b: Problem } = { a: {}, b: {} };
    let restGaps: number[] = [];
    let measured = leakIn([0]);
    let tries = 0;
    try {
      // Each pair times one request of each path back to back, and which goes first alternates,
      // so drift on a shared runner and any first-of-pair cost fall on both alike. A round is
      // PAIRS_PER_ROUND pairs, and its gap their median (P-1218).
      const measureRounds = async (attempt: number) => {
        const gaps: number[] = [];
        for (let i = 0; i < ROUNDS; i++) {
          const pairGaps: number[] = [];
          for (let p = 0; p < PAIRS_PER_ROUND; p++) {
            const n = i * PAIRS_PER_ROUND + p;
            const unknownCall = () => timed(`nobody.${attempt}.${n}.${run}@1minit.com`);
            const wrongCall = () => timed(admins[n % 2]!.email, 'not the password at all');
            const unknownFirst = n % 2 === 0;
            const one = await (unknownFirst ? unknownCall() : wrongCall());
            const two = await (unknownFirst ? wrongCall() : unknownCall());
            const [unknown, wrong] = unknownFirst ? [one, two] : [two, one];
            expect(unknown.res.status).toBe(401);
            expect(wrong.res.status).toBe(401);
            // Rule 8's hard proof, whatever the clock says: the same hash work on both paths,
            // exactly one hash checked each, with the same argon2 cost (the dummy hash is made with
            // the real parameters). An unknown e-mail that skipped the dummy check fails here.
            expect([unknown.checks, wrong.checks]).toEqual([1, 1]);
            expect(unknown.params).toStartWith('$argon2id$');
            expect(unknown.params).toBe(wrong.params);
            unknownMs.push(unknown.ms);
            wrongMs.push(wrong.ms);
            pairGaps.push(unknown.restMs - wrong.restMs);
            if (attempt === 0 && n === 0)
              first = {
                a: (await unknown.res.json()) as Problem,
                b: (await wrong.res.json()) as Problem,
              };
          }
          pairGaps.sort((x, y) => x - y);
          gaps.push(pairGaps[Math.floor(pairGaps.length / 2)]!);
        }
        return gaps;
      };
      // P-1100 (review): a run too noisy to bound a leak at MAX_BOUND_MS is measured again.
      for (; tries < MEASURE_TRIES; tries++) {
        restGaps = await measureRounds(tries);
        measured = leakIn(restGaps);
        if (!measured.tooNoisy) break;
      }
    } finally {
      sleepSpy.mockRestore();
    }
    const { a, b } = first;
    expect(a.reason).toBe('invalid_credentials');
    expect({ ...b, instance: a.instance, request_id: a.request_id } as Problem).toEqual(a);
    // Neither path answers before the floor.
    expect(Math.min(...unknownMs, ...wrongMs)).toBeGreaterThanOrEqual(FLOOR_MS - 5);
    // With the hash work equal, what is left to differ is the time outside the hash and the
    // floor's wait, compared round by round. Timing whole requests compared mostly the hash: on a
    // loaded runner it is nearly all of a request and swings by more than the bound from one call
    // to the next (165 ms against 139 ms on CI). The floor's wait is taken out too: a request
    // that ends inside the floor waits the floor minus its hash time, so counting the wait as
    // "outside the hash" compared the two hashes again (a 79 ms median gap on a loaded runner,
    // P-0295). What is left takes tens of milliseconds and the rounds agree within about 10 ms,
    // even with the CPU saturated, so a path with extra work moves this median by all of that
    // work.
    //
    // P-0914: the check used to allow 50 ms, and still failed on #857's queue run (64 ms). That
    // gap was real work: a known e-mail's failure awaited the alert rules (a count and, past five
    // failures, an audited transaction) and an unknown one's did not. They now run after the
    // answer for both, and the gap is gone: |median| ≤ 3.1 ms in 18 runs, idle and with every
    // core saturated twice over, while 30 extra lookups on one path (about 25 ms) moved it 25 to
    // 98 ms, on the same side in 14 or 15 rounds of 15. Noise moves the gap either way from one
    // round to the next; extra work moves it the same way in every round. So a leak is a gap past
    // BOUND_MS (about five times the worst noise measured) on the same side in at least SAME_SIDE
    // of the ROUNDS rounds (by chance alone, with the paths equal: p ≈ 0.035).
    //
    // P-1100 (TRX-874): a merge-group run failed with a 34 ms median gap on the same side in 12
    // rounds, on a loaded runner; 12 local runs (six idle, six with every core saturated) kept the
    // median within 4.5 ms. A fixed 15 ms bound did not widen with the noise of a slower machine,
    // so the bound is now BOUND_MS or three of the rounds' own median absolute deviations, as
    // `leakIn` says.
    // The bound is BOUND_MS or three median absolute deviations, at most MAX_BOUND_MS: a run that
    // stays noisier than that after MEASURE_TRIES fails as too noisy to rule a leak out.
    //
    // P-1218 (TRX-992): CI failed twice more on a loaded runner: too noisy in three tries, and a
    // positive control that did not see its own shifted rounds as a leak (four or more of fifteen
    // single-pair rounds more than twice the bound out the other way). Per-request dumps under
    // load (330 pairs) showed both paths with the same heavy tail (median 15–17 ms outside the hash,
    // 95th percentile 68–75 ms, the worst 367 ms), on either side alike: load, not work on one
    // path, and not the hash limiter (P-1151: its wait is inside the timed check, taken out with
    // the hash) nor the early refusal (P-1171: members only). Each round's gap is now the median of
    // PAIRS_PER_ROUND pairs, so a spike in one pair no longer decides a round; the bound, the noise
    // ceiling, the rounds and SAME_SIDE are unchanged, and so is the positive control.
    expect({
      leak: measured.leak,
      tooNoisy: measured.tooNoisy,
      tries: tries + (measured.tooNoisy ? 0 : 1),
      gap: Math.round(measured.gap),
      sameSide: measured.sameSide,
      boundMs: Math.round(measured.boundMs),
    }).toMatchObject({ leak: false, tooNoisy: false });
    // Positive control, on this run's own rounds: one path doing extra work outside the hash moves
    // every round's gap the same way. The same rounds with twice the bound added to each must count
    // as a leak, so the bound this run chose still catches a real one. (An unknown e-mail that
    // skipped the dummy hash fails earlier, at the exact count of one argon2 check per path.)
    const shifted = leakIn(restGaps.map((g) => g + 2 * measured.boundMs));
    expect(shifted.leak).toBe(true);
  }, 420_000);

  test('the rule 8 leak test never passes a large same-side gap, however noisy the rounds (P-1100)', () => {
    // A noisy runner (rounds spread by about ±60 ms, so three MADs ask for more than MAX_BOUND_MS)
    // with a real 50 ms leak on one path: never a pass. It is too noisy to judge, or a leak.
    const spread = [-60, 55, -45, 60, -50, 40, -35, 58, -42, 30, -25, 48, -55, 20, -15];
    const leaking = leakIn(spread.map((g) => g + 50));
    expect(leaking.tooNoisy || leaking.leak).toBe(true);
    // Moderate noise (within the ceiling) and the same 50 ms leak: a leak.
    const moderate = [-8, 6, -4, 9, -7, 5, -3, 8, -6, 4, -2, 7, -5, 3, -1];
    expect(leakIn(moderate.map((g) => g + 50))).toMatchObject({ leak: true, tooNoisy: false });
    // The same moderate rounds without a leak pass, and an all-zero run sits at BOUND_MS.
    expect(leakIn(moderate)).toMatchObject({ leak: false, tooNoisy: false });
    expect(leakIn(Array.from({ length: ROUNDS }, () => 0)).boundMs).toBe(BOUND_MS);
  });

  test('password, then TOTP: a session that reads GET /me; attempts and audit written (rules 9, 12)', async () => {
    const admin = await makeAdmin('happy');
    const from = nextIp();
    const first = await signInPassword(admin.email, from);
    expect(first.status).toBe(200);
    const challenge = (await first.json()) as {
      factors: { id: string; kind: string; label: string }[];
    };
    expect(challenge.factors).toEqual([{ id: admin.factorId!, kind: 'totp', label: 'Phone' }]);
    const pending = cookiesOf(first);
    expect(pending).toStartWith('mm_admin_signin=');
    // A right password writes no audit row: only the attempt (rule 9).
    expect(await auditSince(admin.adminId, 0)).toEqual([]);

    const second = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: code(admin.secret) },
      from,
      pending,
    );
    expect(second.status).toBe(204);
    const session = cookiesOf(second);
    expect(session).toStartWith('mm_admin=');

    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(200);

    const attempts = await database.db
      .select({ step: adminLoginAttempts.step, success: adminLoginAttempts.success })
      .from(adminLoginAttempts)
      .where(eq(adminLoginAttempts.adminId, admin.adminId))
      .orderBy(adminLoginAttempts.id);
    expect(attempts).toEqual([
      { step: 'password', success: true },
      { step: 'mfa', success: true },
    ]);
    const [audit] = await database.db
      .select({ action: adminAuditLog.action })
      .from(adminAuditLog)
      .where(eq(adminAuditLog.adminId, admin.adminId))
      .orderBy(desc(adminAuditLog.id))
      .limit(1);
    expect(audit?.action).toBe('admin.session.create');
    // Exactly one row for the whole sign-in, written by the factor step.
    expect(await auditSince(admin.adminId, 0)).toEqual(['admin.session.create']);

    // The pending sign-in is spent: the same cookie cannot make a second session.
    const again = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: code(admin.secret, 1) },
      from,
      pending,
    );
    expect(again.status).toBe(401);
    expect(await auditSince(admin.adminId, 0)).toEqual(['admin.session.create']);
  });

  test('a TOTP code works once, even with a new pending sign-in (rule 12)', async () => {
    const admin = await makeAdmin('replay');
    const from = nextIp();
    const used = code(admin.secret);
    const one = cookiesOf(await signInPassword(admin.email, from));
    expect(
      (await call('/auth/mfa/totp', { factor_id: admin.factorId, code: used }, from, one)).status,
    ).toBe(204);
    const two = cookiesOf(await signInPassword(admin.email, from));
    const replay = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: used },
      from,
      two,
    );
    expect(replay.status).toBe(422);
    expect(await replay.json()).toMatchObject({ reason: 'code_wrong', tries_left: 9 });
  });

  test(
    'ten failures lock the account for this address, even for the right password (rule 10)',
    { timeout: 30_000 },
    async () => {
      keepFloor = true;
      const admin = await makeAdmin('lockout');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      // Wrong codes count too.
      for (let i = 0; i < 3; i++) {
        const res = await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: '000000' },
          from,
          pending,
        );
        expect(res.status).toBe(422);
      }
      for (let i = 0; i < 6; i++) {
        expect((await signInPassword(admin.email, from, 'wrong guess')).status).toBe(401);
      }
      // A plain failure, of the password or of the code, writes no audit row.
      expect(await auditSince(admin.adminId, 0)).toEqual([]);
      const tenth = await signInPassword(admin.email, from, 'wrong guess');
      expect(tenth.status).toBe(423);
      expect(await tenth.json()).toMatchObject({ reason: 'locked' });
      // The locking failure writes exactly the lockout.
      expect(await auditSince(admin.adminId, 0)).toEqual(['admin.lockout.start']);
      const right = await signInPassword(admin.email, from);
      expect(right.status).toBe(423);
      // Another address is not locked.
      expect((await signInPassword(admin.email, nextIp())).status).toBe(200);
      const [lock] = await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, admin.adminId),
            eq(adminAuditLog.action, 'admin.lockout.start'),
          ),
        );
      expect(lock).toBeDefined();
    },
  );

  test('P-1355: a recovery code is used from an address inet does not take, the use kept without it', async () => {
    const admin = await makeAdmin('recovery-zone');
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    const from = 'fe80::1%eth0';
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const res = await call('/auth/recovery-code', { code: codes[0]! }, from, pending);
    expect(res.status).toBe(204);
  });

  test('a recovery code signs in once, for factor enrolment only (rule 15)', async () => {
    const admin = await makeAdmin('recovery');
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const mark = await auditMark(admin.adminId);
    const res = await call('/auth/recovery-code', { code: codes[0]!.toLowerCase() }, from, pending);
    expect(res.status).toBe(204);
    expect(await auditSince(admin.adminId, mark)).toEqual(['admin.recovery_code.use']);
    const session = cookiesOf(res);
    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(200);
    const token = session.split('=')[1]!;
    const resolved = await access.sessions.resolve(token, clock);
    const narrowed = await access.ports.status({
      principal: { adminId: admin.adminId, sessionId: resolved!.sessionId },
      permission: 'audit.read',
      scoped: false,
      request: { method: 'GET', path: '/admin/v1/audit', headers: new Headers(), ip: from },
    });
    expect(narrowed).toEqual({
      allow: false,
      code: 'mfa_enrolment_required',
      details: { cause: 'recovery' },
    });
    // The code is spent.
    const again = cookiesOf(await signInPassword(admin.email, from));
    const reuse = await call('/auth/recovery-code', { code: codes[0] }, from, again);
    expect(reuse.status).toBe(422);
  });

  test('blocked states after a right password: suspended, invited, no factor (rules 11, 16)', async () => {
    const suspended = await makeAdmin('suspended', { status: 'suspended' });
    const invited = await makeAdmin('invited', { status: 'invited', factor: false });
    const nofactor = await makeAdmin('nofactor', { factor: false });
    const reasons = async (email: string) =>
      ((await (await signInPassword(email, nextIp())).json()) as { reason: string }).reason;
    expect(await reasons(suspended.email)).toBe('suspended');
    expect(await reasons(invited.email)).toBe('mfa_enrolment_required');
    expect(await reasons(nofactor.email)).toBe('mfa_enrolment_required');
    // `cause` tells the console which words to show (MOD-01-API-05).
    const cause = async (email: string) =>
      ((await (await signInPassword(email, nextIp())).json()) as { cause?: string }).cause;
    expect(await cause(invited.email)).toBe('invited');
    expect(await cause(nofactor.email)).toBe('no_factor');
  });

  test('no pending sign-in: the second step is 401', async () => {
    const res = await call(
      '/auth/mfa/totp',
      { factor_id: crypto.randomUUID(), code: '123456' },
      nextIp(),
    );
    expect(res.status).toBe(401);
  });

  test('sign-out revokes the session and clears the cookie', async () => {
    const admin = await makeAdmin('signout');
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const session = cookiesOf(
      await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret) },
        from,
        pending,
      ),
    );
    const mark = await auditMark(admin.adminId);
    const out = await app.request('/admin/v1/auth/sign-out', {
      method: 'POST',
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(out.status).toBe(204);
    expect(await auditSince(admin.adminId, mark)).toEqual(['admin.session.sign_out']);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    const me = await app.request('/admin/v1/me', {
      headers: { cookie: session, 'cf-connecting-ip': from },
    });
    expect(me.status).toBe(401);
    expect(await me.json()).toMatchObject({ reason: 'session_expired' });
  });

  test(
    'a burst of concurrent wrong codes is counted one at a time: no more than ten are checked (rule 10)',
    { timeout: 60_000 },
    async () => {
      const admin = await makeAdmin('burst');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      // Wrong codes only: a right code inside the burst could win the race under load, finish the
      // sign-in and end the pending step, so the later calls would answer 401, not 423
      // (GAP-MOD01-35). The right code is sent after the lockout instead, below.
      const wrong = Array.from({ length: 60 }, (_, i) => String(100000 + i));
      const answers = await Promise.all(
        wrong.map((c) =>
          call('/auth/mfa/totp', { factor_id: admin.factorId, code: c }, from, pending),
        ),
      );
      // Then keep guessing one at a time until the lockout answers.
      let last = 0;
      for (let i = 0; i < 12 && last !== 423; i++) {
        last = (
          await call('/auth/mfa/totp', { factor_id: admin.factorId, code: '999999' }, from, pending)
        ).status;
      }
      expect(last).toBe(423);
      // The lockout holds against the right code too.
      const right = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret) },
        from,
        pending,
      );
      expect(right.status).toBe(423);
      const checked = await database.db
        .select({ id: adminLoginAttempts.id })
        .from(adminLoginAttempts)
        .where(
          and(
            eq(adminLoginAttempts.adminId, admin.adminId),
            eq(adminLoginAttempts.failureReason, 'wrong_totp'),
          ),
        );
      expect(checked.length).toBeLessThanOrEqual(10);
      expect(answers.filter((r) => r.status === 429).length).toBeGreaterThan(0);
    },
  );

  test(
    'a burst of concurrent wrong passwords: no more than ten are checked, then the lock answers (rule 10, GAP-MOD01-15 (l))',
    { timeout: 60_000 },
    async () => {
      const admin = await makeAdmin('pw-burst');
      const from = nextIp();
      const checksBefore = passwordChecks;
      const answers = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          signInPassword(admin.email, from, `a wrong synthetic phrase ${i}`),
        ),
      );
      // Then keep guessing one at a time until the lockout answers.
      let last = 0;
      for (let i = 0; i < 12 && last !== 423; i++) {
        last = (await signInPassword(admin.email, from, 'one more wrong synthetic phrase')).status;
      }
      expect(last).toBe(423);
      // The lockout holds against the right password too.
      expect((await signInPassword(admin.email, from)).status).toBe(423);
      // Counted one at a time: the verifier ran at most ten times for this account and address.
      expect(passwordChecks - checksBefore).toBeLessThanOrEqual(10);
      const wrong = await database.db
        .select({ id: adminLoginAttempts.id })
        .from(adminLoginAttempts)
        .where(
          and(
            eq(adminLoginAttempts.adminId, admin.adminId),
            eq(adminLoginAttempts.failureReason, 'wrong_password'),
          ),
        );
      expect(wrong.length).toBeLessThanOrEqual(10);
      expect(answers.every((r) => r.status !== 200)).toBe(true);
    },
  );

  test('a right password under older Argon2 parameters is re-hashed at sign-in (GAP-MOD01-15 (c))', async () => {
    const admin = await makeAdmin('rehash');
    const old = await Bun.password.hash(PASSWORD, {
      algorithm: 'argon2id',
      memoryCost: 19_456,
      timeCost: 2,
    });
    expect(passwordHashing.needsRehash(old)).toBe(true);
    await database.db
      .update(adminUsers)
      .set({ passwordHash: old })
      .where(eq(adminUsers.id, admin.adminId));
    const from = nextIp();
    expect((await signInPassword(admin.email, from)).status).toBe(200);
    const [row] = await database.db
      .select({ hash: adminUsers.passwordHash })
      .from(adminUsers)
      .where(eq(adminUsers.id, admin.adminId));
    expect(row!.hash).not.toBe(old);
    expect(passwordHashing.needsRehash(row!.hash!)).toBe(false);
    expect(await verifyPassword(PASSWORD, row!.hash!)).toBe(true);
  });

  test('a disallowed address is refused before the password is looked at (both steps)', async () => {
    const admin = await makeAdmin('ipfirst');
    const from = nextIp();
    const [rule] = await withAdminTx(database, (tx) =>
      tx.execute<{ id: string }>(
        sql`INSERT INTO ip_access_rules (cidr, list, scope, reason, expires_at) VALUES (${`${from}/32`}::cidr, 'deny'::list_kind_t, 'admin', 'sign-in test', now() + interval '1 hour') RETURNING id`,
      ),
    );
    try {
      for (const password of [PASSWORD, 'wrong guess']) {
        const res = await signInPassword(admin.email, from, password);
        expect(((await res.json()) as { reason: string }).reason).toBe('ip_not_allowed');
      }
    } finally {
      await withAdminTx(database, (tx) =>
        tx.execute(sql`DELETE FROM ip_access_rules WHERE id = ${rule!.id}::uuid`),
      );
    }
  });

  test('a TOTP secret that does not open answers 503 and leaves an attempt row', async () => {
    const admin = await makeAdmin('badsecret');
    await withAdminTx(database, (tx) =>
      tx
        .update(adminMfaFactors)
        .set({ totpSecretEnc: new Uint8Array(80) })
        .where(eq(adminMfaFactors.id, admin.factorId!)),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const res = await call(
      '/auth/mfa/totp',
      { factor_id: admin.factorId, code: '123456' },
      from,
      pending,
    );
    expect(res.status).toBe(503);
    const [row] = await database.db
      .select({ reason: adminLoginAttempts.failureReason })
      .from(adminLoginAttempts)
      .where(eq(adminLoginAttempts.adminId, admin.adminId))
      .orderBy(desc(adminLoginAttempts.id))
      .limit(1);
    expect(row?.reason).toBe('field_encryption');
  });

  test('a refused recovery-code step does not spend the code', async () => {
    const admin = await makeAdmin('keepcode');
    const { codes, digests } = newRecoveryCodes();
    await withAdminTx(database, (tx) =>
      tx.execute(
        sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
          digests.map((d) => sql`${Buffer.from(d)}::bytea`),
          sql`, `,
        )}])`,
      ),
    );
    const from = nextIp();
    const pending = cookiesOf(await signInPassword(admin.email, from));
    const setStatus = (status: 'active' | 'suspended') =>
      withAdminTx(database, (tx) =>
        tx.update(adminUsers).set({ status }).where(eq(adminUsers.id, admin.adminId)),
      );
    await setStatus('suspended');
    const refused = await call('/auth/recovery-code', { code: codes[0] }, from, pending);
    expect(((await refused.json()) as { reason: string }).reason).toBe('suspended');
    await setStatus('active');
    expect((await call('/auth/recovery-code', { code: codes[0] }, from, pending)).status).toBe(204);
  });

  test('without an active admin.login row, sign-in refuses instead of running unlimited', async () => {
    const admin = await makeAdmin('nopolicy');
    const base = testAppDeps();
    const empty = createPolicyStore(staticPolicySource([]));
    await empty.reload();
    const unlimited = createApp({
      ...base,
      surfaces: {
        ...base.surfaces,
        rateLimits: { policies: empty, limiter: createMemoryRateLimiter() },
        auth: { ...base.surfaces.auth, admin: createAdminGuards(access.ports) },
        adminAccess: { readMe: access.readMe, signIn: access.signIn! },
      },
    });
    const res = await unlimited.request('/admin/v1/auth/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': nextIp() },
      body: JSON.stringify({ email: admin.email, password: PASSWORD }),
    });
    expect(res.status).toBe(503);
  });

  describe('passkeys (MOD-01-API-04c, rule 13)', () => {
    /** Signs in with TOTP and adds a software passkey; returns it with the session. */
    const withPasskey = async (label: string) => {
      const admin = await makeAdmin(label);
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const signedIn = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret) },
        from,
        pending,
      );
      const session = cookiesOf(signedIn);
      const key = softwareAuthenticator(ORIGIN);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      expect(options.status).toBe(200);
      const created = await call(
        '/me/mfa/webauthn/register/verify',
        key.register((await options.json()) as { challenge: string }),
        from,
        session,
      );
      return { admin, from, session, key, created };
    };

    const passkeySignIn = async (
      email: string,
      from: string,
      key: ReturnType<typeof softwareAuthenticator>,
      opts?: { userVerified?: boolean },
    ) => {
      const pending = cookiesOf(await signInPassword(email, from));
      const options = await call('/auth/mfa/webauthn/options', {}, from, pending);
      expect(options.status).toBe(200);
      const request = (await options.json()) as { challenge: string; userVerification: string };
      expect(request.userVerification).toBe('required');
      const assertion = key.assert(request, opts);
      return {
        res: await call('/auth/mfa/webauthn/verify', assertion, from, pending),
        again: () => call('/auth/mfa/webauthn/verify', assertion, from, pending),
      };
    };

    test('add a passkey, then sign in with it: audited, counter stored, offered as a factor', async () => {
      const { admin, from, key, created } = await withPasskey('pk-happy');
      expect(created.status).toBe(201);
      const factor = (await created.json()) as { id: string; kind: string; label: string };
      expect(factor).toMatchObject({ kind: 'webauthn', label: 'Laptop' });
      const [audit] = await database.db
        .select({ action: adminAuditLog.action })
        .from(adminAuditLog)
        .where(eq(adminAuditLog.targetId, factor.id));
      expect(audit?.action).toBe('admin.mfa.enrol');

      key.counter = 7;
      // The admin's rows from here on: the password step and the options write none, so the
      // whole passkey sign-in writes exactly the session it made.
      const mark = await auditMark(admin.adminId);
      const { res } = await passkeySignIn(admin.email, from, key);
      expect(res.status).toBe(204);
      expect(await auditSince(admin.adminId, mark)).toEqual(['admin.session.create']);
      const me = await app.request('/admin/v1/me', {
        headers: { cookie: cookiesOf(res), 'cf-connecting-ip': from },
      });
      expect(me.status).toBe(200);
      const [row] = await database.db
        .select({ count: adminMfaFactors.webauthnSignCount, used: adminMfaFactors.lastUsedAt })
        .from(adminMfaFactors)
        .where(eq(adminMfaFactors.id, factor.id));
      expect(row?.count).toBe(7);
      expect(row?.used).not.toBeNull();
    });

    test('a counter that did not go up refuses and raises passkey_anomaly', async () => {
      const { admin, from, key } = await withPasskey('pk-clone');
      key.counter = 5;
      expect((await passkeySignIn(admin.email, from, key)).res.status).toBe(204);
      // The anomaly writes the alert and no session (App. E).
      const mark = await auditMark(admin.adminId);
      const { res } = await passkeySignIn(admin.email, from, key);
      expect(res.status).toBe(422);
      expect(((await res.json()) as { reason: string }).reason).toBe('code_wrong');
      expect(await auditSince(admin.adminId, mark)).toEqual(['security.alert.create']);
      const alerts = await database.db
        .select({ rule: adminSecurityAlerts.rule, evidence: adminSecurityAlerts.evidence })
        .from(adminSecurityAlerts)
        .where(eq(adminSecurityAlerts.adminId, admin.adminId));
      expect(alerts).toEqual([
        {
          rule: 'passkey_anomaly',
          evidence: expect.objectContaining({ stored_sign_count: 5, sign_count: 5 }),
        },
      ]);
    });

    test('without user verification, or with a used challenge, the assertion is refused', async () => {
      const { admin, from, key } = await withPasskey('pk-uv');
      const noUv = await passkeySignIn(admin.email, from, key, { userVerified: false });
      expect(noUv.res.status).toBe(422);
      key.counter = 1;
      const ok = await passkeySignIn(admin.email, from, key);
      expect(ok.res.status).toBe(204);
      // The same assertion again: the pending sign-in has ended and its challenge is gone.
      expect((await ok.again()).status).toBe(401);
    });

    test('a challenge is used once within one pending sign-in', async () => {
      const { admin, from, key } = await withPasskey('pk-once');
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const request = (await (
        await call('/auth/mfa/webauthn/options', {}, from, pending)
      ).json()) as { challenge: string };
      key.counter = 1;
      const wrongSignature = { ...(key.assert(request) as Record<string, unknown>) };
      (wrongSignature.response as Record<string, string>).signature = 'AAAA';
      expect((await call('/auth/mfa/webauthn/verify', wrongSignature, from, pending)).status).toBe(
        422,
      );
      // The right assertion for the spent challenge no longer works.
      const late = await call('/auth/mfa/webauthn/verify', key.assert(request), from, pending);
      expect(late.status).toBe(422);
    });

    test('the same authenticator cannot be added twice', async () => {
      const { from, session, key, created } = await withPasskey('pk-dup');
      expect(created.status).toBe(201);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Again' },
        from,
        session,
      );
      const request = (await options.json()) as {
        challenge: string;
        excludeCredentials: { id: string }[];
      };
      expect(request.excludeCredentials.map((c) => c.id)).toEqual([
        Buffer.from(key.credentialId).toString('base64url'),
      ]);
      const again = await call(
        '/me/mfa/webauthn/register/verify',
        key.register(request),
        from,
        session,
      );
      expect(again.status).toBe(409);
    });

    test('a passkey from another origin is refused', async () => {
      const { admin, from } = await withPasskey('pk-origin');
      const other = softwareAuthenticator('http://localhost:4000');
      const { res } = await passkeySignIn(admin.email, from, other);
      expect(res.status).toBe(422);
    });

    test('adding a passkey needs a factor verified within the step-up window', async () => {
      const admin = await makeAdmin('pk-stale');
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const session = cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret) },
          from,
          pending,
        ),
      );
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 24 * 3_600_000) })
          .where(eq(adminSessions.adminId, admin.adminId)),
      );
      const res = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      expect(res.status).toBe(403);
      expect(((await res.json()) as { reason: string }).reason).toBe('reauth_required');
    });

    test('a recovery-code session that adds a passkey is no longer narrowed (rule 15)', async () => {
      const admin = await makeAdmin('pk-recover');
      const { codes, digests } = newRecoveryCodes();
      await withAdminTx(database, (tx) =>
        tx.execute(
          sql`SELECT admin_issue_recovery_codes(${admin.adminId}::uuid, ARRAY[${sql.join(
            digests.map((d) => sql`${Buffer.from(d)}::bytea`),
            sql`, `,
          )}])`,
        ),
      );
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const session = cookiesOf(
        await call('/auth/recovery-code', { code: codes[0] }, from, pending),
      );
      const sessionRow = async () =>
        (
          await database.db
            .select({ id: adminSessions.id, factor: adminSessions.mfaFactorId })
            .from(adminSessions)
            .where(eq(adminSessions.adminId, admin.adminId))
        )[0]!;
      const before = await sessionRow();
      expect(before.factor).toBeNull();
      const narrowed = { principal: { adminId: admin.adminId, sessionId: before.id } };
      const outside = {
        ...narrowed,
        permission: '',
        scoped: false,
        request: { method: 'GET', path: '/admin/v1/members', headers: new Headers(), ip: from },
      };
      expect(await access.ports.status(outside)).toMatchObject({ allow: false });

      const key = softwareAuthenticator(ORIGIN);
      const options = await call(
        '/me/mfa/webauthn/register/options',
        { label: 'Laptop' },
        from,
        session,
      );
      const created = await call(
        '/me/mfa/webauthn/register/verify',
        key.register((await options.json()) as { challenge: string }),
        from,
        session,
      );
      expect(created.status).toBe(201);
      const factor = (await created.json()) as { id: string };
      expect((await sessionRow()).factor).toBe(factor.id);
      expect(await access.ports.status(outside)).toEqual({ allow: true });
    });

    test('without a console origin, passkey steps answer 503 and TOTP still works', async () => {
      const off = createAdminAccess({
        appEnv: 'local',
        database,
        now: () => clock,
        signIn: { state: createMemorySignInState(), cipher, passkeys: null, breach },
      });
      const result = await off
        .signIn!.signIn({
          subject: () => 's',
          lockedFor: () => Promise.resolve(0),
          fail: () => Promise.resolve({ lockedFor: 0 }),
        } as never)
        .passkeyOptions('token', { ip: null, userAgent: null });
      expect(result).toEqual({ ok: false, code: 'dependency_unavailable' });
    });
  });

  describe('invites and the own account (MOD-01-API-04d, rules 14–17)', () => {
    const NEW_PASSWORD = 'another long synthetic phrase';

    const request = (method: string, path: string, from: string, cookie: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          'cf-connecting-ip': from,
          cookie,
          // The own-account and own-session writes need a key (GAP-MOD01-19 d): a new one each.
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    const reasonOf = async (res: Response) => ((await res.json()) as { reason: string }).reason;
    const fieldOf = async (res: Response) =>
      ((await res.json()) as { errors: { code: string }[] }).errors[0]?.code;

    const invite = async (label: string, expiresInHours = 72) => {
      const { token, tokenHash } = newInviteToken();
      const email = `${label}.${run}@1minit.com`;
      const [user] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminUsers)
          .values({
            email,
            fullName: 'Synthetic Invited Admin',
            displayName: label,
            status: 'invited',
            inviteTokenHash: tokenHash,
            inviteExpiresAt: new Date(clock.getTime() + expiresInHours * 3_600_000),
          })
          .returning({ id: adminUsers.id }),
      );
      return { token, email, adminId: user!.id };
    };

    const statusOf = async (adminId: string) =>
      (
        await database.db
          .select({ status: adminUsers.status })
          .from(adminUsers)
          .where(eq(adminUsers.id, adminId))
      )[0]?.status;

    const actionsOf = async (adminId: string) =>
      (
        await database.db
          .select({ action: adminAuditLog.action })
          .from(adminAuditLog)
          .where(eq(adminAuditLog.adminId, adminId))
      ).map((r) => r.action);

    /** An active admin signed in with TOTP: the session cookie. */
    const sessionFor = async (admin: Awaited<ReturnType<typeof makeAdmin>>, from: string) => {
      const pending = cookiesOf(await signInPassword(admin.email, from));
      return cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret) },
          from,
          pending,
        ),
      );
    };

    const addTotp = async (from: string, session: string, label = 'Second phone') => {
      const started = await request('POST', '/me/mfa/totp/start', from, session, { label });
      expect(started.status).toBe(200);
      expect(started.headers.get('cache-control')).toBe('no-store');
      const body = (await started.json()) as {
        factor_id: string;
        secret: string;
        otpauth_uri: string;
      };
      const secret = base32Decode(body.secret);
      return { ...body, secretBytes: secret, code: (offset = 0) => code(secret, offset) };
    };

    test('invite → password → app code: active; the token works once (rule 16)', async () => {
      const invited = await invite('inv-happy');
      const from = nextIp();
      // Each request's own rows: a mark of the admin's audit rows just before it.
      let mark = await auditMark(invited.adminId);
      const wrote = async () => {
        const actions = await auditSince(invited.adminId, mark);
        mark = await auditMark(invited.adminId);
        return actions;
      };
      const accepted = await call(`/invites/${invited.token}/accept`, {}, from);
      expect(accepted.status).toBe(204);
      expect(await wrote()).toEqual(['admin.invite.accept']);
      const session = cookiesOf(accepted);
      expect(session).toStartWith('mm_admin=');
      expect((await call(`/invites/${invited.token}/accept`, {}, nextIp())).status).toBe(410);
      expect(await wrote()).toEqual([]);

      // The enrolment session reaches enrolment only.
      expect((await request('GET', '/me', from, session)).status).toBe(200);
      const outside = await request('POST', '/me/recovery-codes/regenerate', from, session);
      expect(outside.status).toBe(403);
      expect(await wrote()).toEqual([]);

      expect(
        (await request('POST', '/me/password', from, session, { password: NEW_PASSWORD })).status,
      ).toBe(204);
      expect(await wrote()).toEqual(['admin.password.set']);
      expect(await statusOf(invited.adminId)).toBe('invited');
      const app2 = await addTotp(from, session, 'Phone');
      expect(await wrote()).toEqual(['admin.mfa.enrol_start']);
      const confirmed = await request('POST', '/me/mfa/totp/confirm', from, session, {
        factor_id: app2.factor_id,
        code: app2.code(),
      });
      expect(confirmed.status).toBe(201);
      expect(await wrote()).toEqual(['admin.mfa.enrol']);
      expect(await statusOf(invited.adminId)).toBe('active');

      const codes = await request('POST', '/me/recovery-codes/regenerate', from, session);
      expect(codes.status).toBe(200);
      expect(await wrote()).toEqual(['admin.recovery_codes.issue']);
      expect(codes.headers.get('cache-control')).toBe('no-store');
      expect(((await codes.json()) as { codes: string[] }).codes).toHaveLength(10);
      expect(await actionsOf(invited.adminId)).toEqual(
        expect.arrayContaining([
          'admin.invite.accept',
          'admin.password.set',
          'admin.mfa.enrol',
          'admin.recovery_codes.issue',
        ]),
      );
    });

    test('an expired, unknown or malformed invite token gets one answer: 410', async () => {
      const expired = await invite('inv-old', -1);
      for (const token of [expired.token, randomBytes(32).toString('base64url'), 'short']) {
        const res = await call(`/invites/${token}/accept`, {}, nextIp());
        expect(res.status).toBe(410);
        expect(await reasonOf(res)).toBe('expired');
      }
    });

    test('password rules: length, words, breached, not the current one (rule 17)', async () => {
      const admin = await makeAdmin('pw-rules');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const set = (password: string) =>
        request('POST', '/me/password', from, session, { password });
      expect(await fieldOf(await set('too short'))).toBe('too_short');
      // P-0631: the message is the en catalogue's, placeholders filled (FieldErrorSchema needs one).
      const short = (await (await set('too short')).json()) as { errors: { message: string }[] };
      expect(short.errors[0]?.message).toMatch(/^Password needs at least \d+ characters\.$/);
      expect(await fieldOf(await set('a long password with 1minit inside'))).toBe('not_allowed');
      expect(await fieldOf(await set(`${admin.email.split('@')[0]} is my password`))).toBe(
        'not_allowed',
      );
      expect(await fieldOf(await set(BREACHED))).toBe('breached');
      expect(await fieldOf(await set(PASSWORD))).toBe('not_allowed');
      expect((await set(NEW_PASSWORD)).status).toBe(204);
      expect((await signInPassword(admin.email, nextIp(), NEW_PASSWORD)).status).toBe(200);
    });

    test('a stale session needs step-up for every own-account write', async () => {
      const admin = await makeAdmin('stale-own');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 24 * 3_600_000) })
          .where(eq(adminSessions.adminId, admin.adminId)),
      );
      for (const [method, path, body] of [
        ['POST', '/me/password', { password: NEW_PASSWORD }],
        ['POST', '/me/mfa/totp/start', { label: 'x' }],
        ['DELETE', `/me/mfa/${admin.factorId}`, undefined],
        ['POST', '/me/recovery-codes/regenerate', undefined],
      ] as const) {
        const res = await request(method, path, from, session, body);
        expect(res.status).toBe(403);
        expect(await reasonOf(res)).toBe('reauth_required');
      }
    });

    test('own-account writes need an Idempotency-Key; a replay runs nothing twice (GAP-MOD01-19 d)', async () => {
      const admin = await makeAdmin('idem-own');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const write = (method: string, path: string, body: unknown, key?: string) =>
        app.request(`/admin/v1${path}`, {
          method,
          headers: {
            'cf-connecting-ip': from,
            cookie: session,
            ...(key ? { 'idempotency-key': key } : {}),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

      // Without the header every one of them is refused before anything runs.
      for (const [method, path, body] of [
        ['POST', '/me/password', { password: NEW_PASSWORD }],
        ['POST', '/me/mfa/totp/start', { label: 'x' }],
        ['POST', '/me/mfa/totp/confirm', { factor_id: crypto.randomUUID(), code: '000000' }],
        ['DELETE', `/me/mfa/${crypto.randomUUID()}`, undefined],
        ['POST', '/me/recovery-codes/regenerate', undefined],
        ['POST', '/me/mfa/webauthn/register/options', { label: 'Key' }],
        ['POST', '/me/mfa/webauthn/register/verify', {}],
        ['DELETE', `/me/sessions/${crypto.randomUUID()}`, undefined],
      ] as const) {
        const res = await write(method, path, body);
        expect([path, res.status]).toEqual([path, 400]);
        expect(await reasonOf(res)).toBe('idempotency_key_required');
      }
      expect(await actionsOf(admin.adminId)).not.toContain('admin.password.set');

      // The password: the replay answers 204 again and writes no second audit row.
      const key = crypto.randomUUID();
      const first = await write('POST', '/me/password', { password: NEW_PASSWORD }, key);
      const replay = await write('POST', '/me/password', { password: NEW_PASSWORD }, key);
      expect([first.status, replay.status]).toEqual([204, 204]);
      const sets = (await actionsOf(admin.adminId)).filter((a) => a === 'admin.password.set');
      expect(sets).toHaveLength(1);
      // The same key with another body: the body is not part of this route's fingerprint, so
      // the first answer is given again and nothing runs; the password stays the first one.
      const other = await write('POST', '/me/password', { password: `${NEW_PASSWORD} two` }, key);
      expect(other.status).toBe(204);
      expect(
        (await actionsOf(admin.adminId)).filter((a) => a === 'admin.password.set'),
      ).toHaveLength(1);
    });

    test('nothing derived from a password or a code is kept with the key (review of #113)', async () => {
      const admin = await makeAdmin('idem-print');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const write = async (path: string, body: unknown) => {
        const key = crypto.randomUUID();
        await app.request(`/admin/v1${path}`, {
          method: 'POST',
          headers: {
            'cf-connecting-ip': from,
            cookie: session,
            'idempotency-key': key,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        });
        return [...claimedPrints].find(([stored]) => stored.endsWith(key))?.[1];
      };
      // Two different bodies leave the same fingerprint: the body is not in it. (A fingerprint
      // over the body would be a fast hash of the password, in the store for 24 hours.)
      const first = await write('/me/password', { password: 'too short' });
      const second = await write('/me/password', { password: NEW_PASSWORD });
      expect(first).toMatch(/^[0-9a-f]{64}$/);
      expect(second).toBe(first!);
      const factorId = crypto.randomUUID();
      const codeA = await write('/me/mfa/totp/confirm', { factor_id: factorId, code: '000000' });
      const codeB = await write('/me/mfa/totp/confirm', { factor_id: factorId, code: '111111' });
      expect(codeA).toMatch(/^[0-9a-f]{64}$/);
      expect(codeB).toBe(codeA!);
      // A route without a secret in its body still tells two bodies apart.
      const labelA = await write('/me/mfa/webauthn/register/options', { label: 'One' });
      const labelB = await write('/me/mfa/webauthn/register/options', { label: 'Two' });
      expect(labelA).toMatch(/^[0-9a-f]{64}$/);
      expect(labelB).not.toBe(labelA!);
    });

    test('recovery codes and the authenticator secret are never kept for replay', async () => {
      const admin = await makeAdmin('idem-secret');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const write = (path: string, body: unknown, key: string) =>
        app.request(`/admin/v1${path}`, {
          method: 'POST',
          headers: {
            'cf-connecting-ip': from,
            cookie: session,
            'idempotency-key': key,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      const codeRows = () =>
        database.db
          .select({ id: adminRecoveryCodes.id })
          .from(adminRecoveryCodes)
          .where(eq(adminRecoveryCodes.adminId, admin.adminId))
          .orderBy(adminRecoveryCodes.id);
      const keptFor = (key: string) => keptResponses.filter((kept) => kept.key.endsWith(key));

      const codesKey = crypto.randomUUID();
      const issued = await write('/me/recovery-codes/regenerate', undefined, codesKey);
      expect(issued.status).toBe(200);
      const { codes } = (await issued.json()) as { codes: string[] };
      expect(codes).toHaveLength(10);
      const rowsAfterFirst = await codeRows();
      // What the store was given: a status and a marker, none of the codes in any encoding.
      expect(keptFor(codesKey).map((kept) => kept.response)).toEqual([
        { status: 200, headers: [], body: '', withheld: true },
      ]);
      for (let i = 0; i < 2; i++) {
        const again = await write('/me/recovery-codes/regenerate', undefined, codesKey);
        expect(again.status).toBe(409);
        const problem = (await again.json()) as { reason: string; detail: string };
        expect(problem.reason).toBe('idempotency_key_reused');
        expect(problem.detail).toBe(WITHHELD_REPLAY_DETAIL);
        expect(JSON.stringify(problem)).not.toContain(codes[0]!);
      }
      // The handler did not run again: the same ten rows, one audit row.
      expect(await codeRows()).toEqual(rowsAfterFirst);
      expect(
        (await actionsOf(admin.adminId)).filter((a) => a === 'admin.recovery_codes.issue'),
      ).toHaveLength(1);

      const totpKey = crypto.randomUUID();
      const started = await write('/me/mfa/totp/start', { label: 'Tablet' }, totpKey);
      expect(started.status).toBe(200);
      const enrolment = (await started.json()) as { secret: string; factor_id: string };
      expect(keptFor(totpKey).map((kept) => kept.response)).toEqual([
        { status: 200, headers: [], body: '', withheld: true },
      ]);
      const restart = await write('/me/mfa/totp/start', { label: 'Tablet' }, totpKey);
      expect(restart.status).toBe(409);
      expect(await restart.text()).not.toContain(enrolment.secret);
      // The unconfirmed factor of the first answer is still the one on the account.
      const [factor] = await database.db
        .select({ id: adminMfaFactors.id })
        .from(adminMfaFactors)
        .where(
          and(eq(adminMfaFactors.adminId, admin.adminId), eq(adminMfaFactors.label, 'Tablet')),
        );
      expect(factor?.id).toBe(enrolment.factor_id);

      // Nothing the API kept in this whole file holds a secret of these two answers.
      const everything = JSON.stringify(keptResponses);
      const base64 = (text: string) => Buffer.from(text).toString('base64').replace(/=+$/, '');
      for (const secret of [...codes, enrolment.secret]) {
        expect(everything).not.toContain(secret);
        expect(everything).not.toContain(base64(secret));
      }
    });

    test('the last factor cannot be removed; another one can (rule 14)', async () => {
      const admin = await makeAdmin('remove');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const last = await request('DELETE', `/me/mfa/${admin.factorId}`, from, session);
      expect(last.status).toBe(409);
      expect(await reasonOf(last)).toBe('last_method');

      const second = await addTotp(from, session);
      expect(
        (
          await request('POST', '/me/mfa/totp/confirm', from, session, {
            factor_id: second.factor_id,
            code: second.code(),
          })
        ).status,
      ).toBe(201);
      const mark = await auditMark(admin.adminId);
      expect((await request('DELETE', `/me/mfa/${admin.factorId}`, from, session)).status).toBe(
        204,
      );
      expect(await auditSince(admin.adminId, mark)).toEqual(['admin.mfa.remove']);
      expect((await request('DELETE', `/me/mfa/${admin.factorId}`, from, session)).status).toBe(
        404,
      );
      expect((await request('DELETE', `/me/mfa/${second.factor_id}`, from, session)).status).toBe(
        409,
      );
      expect(await actionsOf(admin.adminId)).toContain('admin.mfa.remove');
    });

    test('confirming checks the row itself: another admin or a replaced secret is not_found', async () => {
      const owner = await makeAdmin('confirm-owner');
      const other = await makeAdmin('confirm-other');
      const from = nextIp();
      const session = await sessionFor(owner, from);
      const first = await addTotp(from, session);
      await addTotp(from, session); // replaces `first`
      const repo = createOwnAccountRepository(database);
      const [row] = await database.db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(eq(adminSessions.adminId, owner.adminId));
      const confirm = (adminId: string, factorId: string) =>
        repo.confirmTotp({
          caller: { ip: null, userAgent: null },
          adminId,
          sessionId: row!.id,
          factorId,
          at: clock,
        });
      expect(await confirm(owner.adminId, first.factor_id)).toBe('not_found');
      const third = await addTotp(from, session);
      expect(await confirm(other.adminId, third.factor_id)).toBe('not_found');
      expect(await confirm(owner.adminId, third.factor_id)).toBe('confirmed');
    });

    test('app enrolment: a wrong code is refused, a new start replaces the unconfirmed secret', async () => {
      const admin = await makeAdmin('totp-enrol');
      const from = nextIp();
      const session = await sessionFor(admin, from);
      const first = await addTotp(from, session);
      const wrong = await request('POST', '/me/mfa/totp/confirm', from, session, {
        factor_id: first.factor_id,
        code: '000000' === first.code() ? '111111' : '000000',
      });
      expect(wrong.status).toBe(422);
      const second = await addTotp(from, session);
      const stale = await request('POST', '/me/mfa/totp/confirm', from, session, {
        factor_id: first.factor_id,
        code: first.code(),
      });
      expect(stale.status).toBe(404);
      const ok = await request('POST', '/me/mfa/totp/confirm', from, session, {
        factor_id: second.factor_id,
        code: second.code(),
      });
      expect(ok.status).toBe(201);
      expect(second.otpauth_uri).toStartWith('otpauth://totp/');
    });
  });

  describe('step-up, keep-alive and own sessions (MOD-01-API-05, rules 6, 18–20)', () => {
    const send = (method: string, path: string, from: string, cookie: string, body?: unknown) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          'cf-connecting-ip': from,
          cookie,
          // The own-account and own-session writes need a key (GAP-MOD01-19 d): a new one each.
          ...(method === 'GET' ? {} : { 'idempotency-key': crypto.randomUUID() }),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async <T>(res: Response) => (await res.json()) as T;

    const signedIn = async (
      admin: Awaited<ReturnType<typeof makeAdmin>>,
      from: string,
      offset = 0,
    ) => {
      const pending = cookiesOf(await signInPassword(admin.email, from));
      return cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret, offset) },
          from,
          pending,
        ),
      );
    };
    const me = async (from: string, cookie: string) =>
      json<{
        session: { id: string; kind: string; reauth_until: string | null; idle_expires_at: string };
        enrolment: {
          password_set: boolean;
          password_set_at: string | null;
          confirmed_factors: number;
          must_add_factor: boolean;
        };
        factors: { id: string; kind: string }[];
        recovery_codes_left: number;
        passkeys_enabled: boolean;
      }>(await send('GET', '/me', from, cookie));
    const stale = (sessionId: string) =>
      withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 3_600_000) })
          .where(eq(adminSessions.id, sessionId)),
      );

    test('the password step says whether passkeys and recovery codes are offered', async () => {
      const admin = await makeAdmin('su-flags');
      const res = await signInPassword(admin.email, nextIp());
      expect(await json(res)).toMatchObject({
        passkeys_enabled: true,
        recovery_codes_enabled: false,
      });
    });

    test('GET /me: the password date follows a password change (GAP-MOD01-22 b)', async () => {
      const admin = await makeAdmin('su-date');
      const from = nextIp();
      const session = await signedIn(admin, from);
      const before = (await me(from, session)).enrolment.password_set_at;
      const changed = await send('POST', '/me/password', from, session, {
        password: 'a later long synthetic phrase',
      });
      expect(changed.status).toBeLessThan(300);
      const after = (await me(from, session)).enrolment.password_set_at;
      expect(after).not.toBe(before);
      const [row] = await database.db
        .select({ at: adminUsers.passwordSetAt })
        .from(adminUsers)
        .where(eq(adminUsers.id, admin.adminId));
      expect(after).toBe(row!.at!.toISOString());
    });

    test('a password change clears password_change_required and lifts the narrowing (GAP-MOD01-03, rule 49)', async () => {
      const admin = await makeAdmin('pcr');
      // As an MFA reset, a break-glass close or "This wasn't me" leave it.
      await database.db
        .update(adminUsers)
        .set({ passwordChangeRequired: true })
        .where(eq(adminUsers.id, admin.adminId));
      const from = nextIp();
      const session = await signedIn(admin, from);
      const flag = async () =>
        (
          await json<{ admin: { password_change_required: boolean } }>(
            await send('GET', '/me', from, session),
          )
        ).admin.password_change_required;
      const sessionsList = () => send('GET', '/me/sessions', from, session);

      expect(await flag()).toBe(true);
      const narrowed = await sessionsList();
      expect(String((await json<{ type: string }>(narrowed)).type)).toEndWith(
        ':password_change_required',
      );

      const changed = await send('POST', '/me/password', from, session, {
        password: 'another long synthetic phrase',
      });
      expect(changed.status).toBeLessThan(300);
      expect(await flag()).toBe(false);
      expect((await sessionsList()).status).toBe(200);
      const [row] = await database.db
        .select({ required: adminUsers.passwordChangeRequired })
        .from(adminUsers)
        .where(eq(adminUsers.id, admin.adminId));
      expect(row!.required).toBe(false);
    });

    test('GET /me: the session, enrolment, factors and step-up window', async () => {
      const admin = await makeAdmin('su-me');
      const from = nextIp();
      const session = await signedIn(admin, from);
      const body = await me(from, session);
      expect(body.session.kind).toBe('signed_in');
      // Sign-in checked a factor: step-up holds for the window (5 minutes).
      expect(body.session.reauth_until).toBe(new Date(clock.getTime() + 5 * 60_000).toISOString());
      // The date is the row's own (GAP-MOD01-22 b), not the time of this request.
      const [row] = await database.db
        .select({ at: adminUsers.passwordSetAt })
        .from(adminUsers)
        .where(eq(adminUsers.id, admin.adminId));
      expect(body.enrolment).toEqual({
        password_set: true,
        password_set_at: row!.at!.toISOString(),
        confirmed_factors: 1,
        must_add_factor: false,
      });
      expect(body.factors.map((f) => f.id)).toEqual([admin.factorId!]);
      expect(body.recovery_codes_left).toBe(0);
      expect(body.passkeys_enabled).toBe(true);
      await stale(body.session.id);
      expect((await me(from, session)).session.reauth_until).toBeNull();
    });

    test('step-up: a wrong code counts, a right one opens the window, a password never does', async () => {
      const admin = await makeAdmin('su-step');
      const from = nextIp();
      const session = await signedIn(admin, from);
      await stale((await me(from, session)).session.id);

      let mark = await auditMark(admin.adminId);
      const wrote = async () => {
        const actions = await auditSince(admin.adminId, mark);
        mark = await auditMark(admin.adminId);
        return actions;
      };
      const wrong = await send('POST', '/auth/step-up', from, session, {
        factor_id: admin.factorId,
        code: '000000',
      });
      expect(wrong.status).toBe(422);
      expect(await json(wrong)).toMatchObject({ reason: 'code_wrong', tries_left: 9 });
      expect(await wrote()).toEqual(['admin.stepup.fail']);

      const password = await send('POST', '/auth/step-up', from, session, { password: PASSWORD });
      expect(password.status).toBe(422);
      expect(await wrote()).toEqual([]);

      // The sign-in used this step's code; the next step is still inside ±1 (rule 12).
      const right = await send('POST', '/auth/step-up', from, session, {
        factor_id: admin.factorId,
        code: code(admin.secret, 1),
      });
      expect(right.status).toBe(200);
      expect(await wrote()).toEqual(['admin.stepup.success']);
      expect(await json(right)).toEqual({
        reauth_until: new Date(clock.getTime() + 5 * 60_000).toISOString(),
      });
      expect((await me(from, session)).session.reauth_until).not.toBeNull();

      // Each code works once.
      const replay = await send('POST', '/auth/step-up', from, session, {
        factor_id: admin.factorId,
        code: code(admin.secret, 1),
      });
      expect(replay.status).toBe(422);

      const actions = (
        await database.db
          .select({ action: adminAuditLog.action })
          .from(adminAuditLog)
          .where(eq(adminAuditLog.adminId, admin.adminId))
      ).map((r) => r.action);
      expect(actions).toEqual(
        expect.arrayContaining(['admin.stepup.fail', 'admin.stepup.success']),
      );
    });

    test('step-up with a passkey: options, then the assertion opens the window once', async () => {
      const admin = await makeAdmin('su-passkey');
      const from = nextIp();
      const session = await signedIn(admin, from);
      const key = softwareAuthenticator(ORIGIN);
      // Each request's own rows: a mark of the admin's audit rows just before it.
      let mark = await auditMark(admin.adminId);
      const wrote = async () => {
        const actions = await auditSince(admin.adminId, mark);
        mark = await auditMark(admin.adminId);
        return actions;
      };
      const options = await send('POST', '/me/mfa/webauthn/register/options', from, session, {
        label: 'Laptop',
      });
      expect(options.status).toBe(200);
      expect(await wrote()).toEqual([]);
      const created = await send(
        'POST',
        '/me/mfa/webauthn/register/verify',
        from,
        session,
        key.register((await options.json()) as { challenge: string }),
      );
      expect(created.status).toBe(201);
      expect(await wrote()).toEqual(['admin.mfa.enrol']);
      const id = (await me(from, session)).session.id;
      await stale(id);

      const request = await send('POST', '/auth/step-up/webauthn/options', from, session, {});
      expect(request.status).toBe(200);
      expect(await wrote()).toEqual([]);
      key.counter = 3;
      const assertion = key.assert((await request.json()) as { challenge: string });
      const passed = await send('POST', '/auth/step-up', from, session, { webauthn: assertion });
      expect(passed.status).toBe(200);
      expect(await wrote()).toEqual(['admin.stepup.success']);
      expect(Date.parse((await json<{ reauth_until: string }>(passed)).reauth_until)).toBe(
        clock.getTime() + 5 * 60_000,
      );
      // The challenge was taken: the same assertion again is refused and counted.
      const replay = await send('POST', '/auth/step-up', from, session, { webauthn: assertion });
      expect(replay.status).toBe(422);
      expect(await wrote()).toEqual(['admin.stepup.fail']);
    });

    test('step-up when the factor secret cannot be read: 503, audited, nothing opened', async () => {
      const admin = await makeAdmin('su-cipher');
      const from = nextIp();
      const session = await signedIn(admin, from);
      const id = (await me(from, session)).session.id;
      await stale(id);
      await withAdminTx(database, (tx) =>
        tx
          .update(adminMfaFactors)
          .set({ totpSecretEnc: new Uint8Array([1]) })
          .where(eq(adminMfaFactors.id, admin.factorId ?? '')),
      );
      const res = await send('POST', '/auth/step-up', from, session, {
        factor_id: admin.factorId,
        code: code(admin.secret, 1),
      });
      expect(res.status).toBe(503);
      const rows = await database.db
        .select({ after: adminAuditLog.after })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, admin.adminId),
            eq(adminAuditLog.action, 'admin.stepup.fail'),
          ),
        );
      expect(rows).toEqual([{ after: { failure_reason: 'field_encryption' } }]);
      expect((await me(from, session)).session.reauth_until).toBeNull();
    });

    test('step-up refuses during a sign-in lockout of the account and address', async () => {
      const admin = await makeAdmin('su-lock');
      const from = nextIp();
      const session = await signedIn(admin, from);
      let last: Response | undefined;
      for (let i = 0; i < 10; i++) {
        last = await send('POST', '/auth/step-up', from, session, {
          factor_id: admin.factorId,
          code: '000000',
        });
      }
      expect(last!.status).toBe(423);
      const locked = await send('POST', '/auth/step-up', from, session, {
        factor_id: admin.factorId,
        code: code(admin.secret, 1),
      });
      expect(locked.status).toBe(423);
    });

    test('keep-alive moves the idle expiry, never past the absolute end (rule 18)', async () => {
      const admin = await makeAdmin('su-keep');
      const from = nextIp();
      const session = await signedIn(admin, from);
      const id = (await me(from, session)).session.id;
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ idleExpiresAt: new Date(clock.getTime() + 60_000) })
          .where(eq(adminSessions.id, id)),
      );
      const mark = await auditMark(admin.adminId);
      const moved = await send('POST', '/auth/keep-alive', from, session);
      expect(moved.status).toBe(200);
      expect(await json(moved)).toMatchObject({
        idle_expires_at: new Date(clock.getTime() + 30 * 60_000).toISOString(),
      });

      // One minute before the 8-hour end: the idle expiry stops there.
      const createdAt = new Date(clock.getTime() - 8 * 3_600_000 + 60_000);
      const end = new Date(createdAt.getTime() + 8 * 3_600_000);
      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ createdAt, expiresAt: end, idleExpiresAt: end })
          .where(eq(adminSessions.id, id)),
      );
      const capped = await send('POST', '/auth/keep-alive', from, session);
      expect(await json(capped)).toEqual({
        idle_expires_at: end.toISOString(),
        expires_at: end.toISOString(),
      });
      // Keep-alive is not audited.
      expect(await auditSince(admin.adminId, mark)).toEqual([]);
    });

    test('own sessions: listed, one ended, an ended one 409, another admin 404, current clears the cookie', async () => {
      const admin = await makeAdmin('su-list');
      const other = await makeAdmin('su-other');
      const a = nextIp();
      const b = nextIp();
      const first = await signedIn(admin, a);
      const second = await signedIn(admin, b, 1);
      const otherSession = await signedIn(other, nextIp());
      const firstId = (await me(a, first)).session.id;
      const otherId = (await me(a, otherSession)).session.id;

      const list = await json<{
        items: { id: string; is_current: boolean; status: string; ip: string }[];
      }>(await send('GET', '/me/sessions', b, second));
      expect(list.items).toHaveLength(2);
      expect(list.items.find((s) => s.is_current)?.ip).toBe(b);

      const mark = await auditMark(admin.adminId);
      expect((await send('DELETE', `/me/sessions/${firstId}`, b, second)).status).toBe(204);
      expect(await auditSince(admin.adminId, mark)).toEqual(['admin.session.revoke']);
      const gone = await send('GET', '/me', a, first);
      expect(gone.status).toBe(401);
      expect(await json(gone)).toMatchObject({ reason: 'session_expired', cause: 'revoked' });
      const again = await send('DELETE', `/me/sessions/${firstId}`, b, second);
      expect(again.status).toBe(409);
      expect((await send('DELETE', `/me/sessions/${otherId}`, b, second)).status).toBe(404);
      // The refused ones write nothing more.
      expect(await auditSince(admin.adminId, mark)).toEqual(['admin.session.revoke']);

      const listed = await json<{
        items: { id: string; status: string; revoke_reason: string | null }[];
      }>(await send('GET', '/me/sessions', b, second));
      expect(listed.items.find((s) => s.id === firstId)).toMatchObject({
        status: 'revoked',
        revoke_reason: 'sign_out_others',
      });

      const secondId = (await me(b, second)).session.id;
      const self = await send('DELETE', `/me/sessions/${secondId}`, b, second);
      expect(self.status).toBe(204);
      expect(self.headers.getSetCookie().join()).toContain('Max-Age=0');
    });

    test('a password change ends the other sessions (GAP-MOD01-17 (d))', async () => {
      const admin = await makeAdmin('su-pw');
      const a = nextIp();
      const b = nextIp();
      const keep = await signedIn(admin, a);
      const lose = await signedIn(admin, b, 1);
      const mark = await auditMark(admin.adminId);
      const changed = await send('POST', '/me/password', a, keep, {
        password: 'a different long synthetic phrase',
      });
      expect(changed.status).toBe(204);
      // One row: the other session ending is part of it, not a row of its own.
      expect(await auditSince(admin.adminId, mark)).toEqual(['admin.password.set']);
      expect((await send('GET', '/me', a, keep)).status).toBe(200);
      const ended = await send('GET', '/me', b, lose);
      expect(await json(ended)).toMatchObject({ reason: 'session_expired', cause: 'revoked' });
    });

    test('a password change ends a sign-in that passed the password step before it (GAP-MOD01-24)', async () => {
      const admin = await makeAdmin('su-pw-pending');
      const a = nextIp();
      const b = nextIp();
      const keep = await signedIn(admin, a);
      // Someone with the old password is between the password and the factor.
      const pending = cookiesOf(await signInPassword(admin.email, b));
      expect(pending).not.toBe('');
      const next = 'a different long synthetic phrase';
      const changed = await send('POST', '/me/password', a, keep, { password: next });
      expect(changed.status).toBe(204);

      // The right code no longer finishes that sign-in: the answer of an expired one.
      const factor = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret, 1) },
        b,
        pending,
      );
      expect(factor.status).toBe(401);
      expect(await json(factor)).toMatchObject({ reason: 'unauthenticated' });
      expect(cookiesOf(factor)).toBe('');
      const live = await database.db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(and(eq(adminSessions.adminId, admin.adminId), isNull(adminSessions.revokedAt)));
      expect(live).toHaveLength(1);

      // A sign-in begun afterwards, with the new password, works.
      const later = cookiesOf(await signInPassword(admin.email, b, next));
      const done = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret, 1) },
        b,
        later,
      );
      expect(done.status).toBe(204);
    });

    test('a password change during the password step of a sign-in ends that sign-in (review of #123)', async () => {
      const admin = await makeAdmin('su-pw-inflight');
      const a = nextIp();
      const b = nextIp();
      const keep = await signedIn(admin, a);
      const sessions = async () =>
        database.db
          .select({ id: adminSessions.id, revokedAt: adminSessions.revokedAt })
          .from(adminSessions)
          .where(eq(adminSessions.adminId, admin.adminId));
      expect(await sessions()).toHaveLength(1);

      // The old password has just been found right, and the sign-in is not yet recorded, when
      // the whole password change runs: its mark is older than the sign-in that follows.
      let changed: Response | undefined;
      afterPasswordCheck = async () => {
        changed = await send('POST', '/me/password', a, keep, {
          password: 'a different long synthetic phrase',
        });
      };
      const pending = cookiesOf(await signInPassword(admin.email, b));
      expect(changed?.status).toBe(204);
      expect(pending).not.toBe('');

      // The factor step sees that the password it rests on has been replaced: the answer of an
      // expired sign-in, and no session is made for it.
      const factor = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret, 1) },
        b,
        pending,
      );
      expect(factor.status).toBe(401);
      expect(await json(factor)).toMatchObject({ reason: 'unauthenticated' });
      expect(cookiesOf(factor)).toBe('');
      expect(await sessions()).toHaveLength(1);
      // The pending sign-in is gone, so the passkey step is refused as well.
      expect((await call('/auth/mfa/webauthn/options', {}, b, pending)).status).toBe(401);
    });

    test('a password change during the factor check of a sign-in ends that sign-in (review of #123)', async () => {
      const admin = await makeAdmin('su-pw-factor');
      const a = nextIp();
      const b = nextIp();
      const keep = await signedIn(admin, a);
      const pending = cookiesOf(await signInPassword(admin.email, b));

      // The factor step has compared the password time and is checking the code when the
      // password changes: the session it then makes must not be handed out.
      let changed: Response | undefined;
      duringFactorCheck = async () => {
        changed = await send('POST', '/me/password', a, keep, {
          password: 'a different long synthetic phrase',
        });
      };
      const factor = await call(
        '/auth/mfa/totp',
        { factor_id: admin.factorId, code: code(admin.secret, 1) },
        b,
        pending,
      );
      expect(changed?.status).toBe(204);
      expect(factor.status).toBe(401);
      expect(cookiesOf(factor)).toBe('');
      const live = await database.db
        .select({ id: adminSessions.id })
        .from(adminSessions)
        .where(and(eq(adminSessions.adminId, admin.adminId), isNull(adminSessions.revokedAt)));
      expect(live).toHaveLength(1);
      expect((await send('GET', '/me', a, keep)).status).toBe(200);
    });

    test('an invite session is not a fresh factor check; confirming a factor is', async () => {
      const { token, tokenHash } = newInviteToken();
      const [user] = await withAdminTx(database, (tx) =>
        tx
          .insert(adminUsers)
          .values({
            email: `su-invite.${run}@1minit.com`,
            fullName: 'Synthetic Invited Admin',
            displayName: 'su-invite',
            status: 'invited',
            inviteTokenHash: tokenHash,
            inviteExpiresAt: new Date(clock.getTime() + 3_600_000),
          })
          .returning({ id: adminUsers.id }),
      );
      expect(user).toBeDefined();
      const from = nextIp();
      const session = cookiesOf(await call(`/invites/${token}/accept`, {}, from));
      const before = await me(from, session);
      expect(before.session).toMatchObject({ kind: 'enrolment', reauth_until: null });
      expect(before.enrolment).toEqual({
        password_set: false,
        password_set_at: null,
        confirmed_factors: 0,
        must_add_factor: true,
      });
      const started = await json<{ factor_id: string; secret: string }>(
        await send('POST', '/me/mfa/totp/start', from, session, { label: 'Phone' }),
      );
      const confirmed = await send('POST', '/me/mfa/totp/confirm', from, session, {
        factor_id: started.factor_id,
        code: code(base32Decode(started.secret)),
      });
      expect(confirmed.status).toBe(201);
      expect((await me(from, session)).session.reauth_until).not.toBeNull();
    });
  });

  describe("other admins' sessions (MOD-01-API-05b, rule 21)", () => {
    const send = (
      method: string,
      path: string,
      from: string,
      cookie: string,
      body?: unknown,
      key?: string,
    ) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          'cf-connecting-ip': from,
          cookie,
          // A test of another admin's sessions passes its own key or none; the caller's own
          // writes under `/me` always need one (GAP-MOD01-19 d).
          ...(key
            ? { 'idempotency-key': key }
            : method !== 'GET' && path.startsWith('/me/')
              ? { 'idempotency-key': crypto.randomUUID() }
              : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const json = async <T>(res: Response) => (await res.json()) as T;
    const signedIn = async (
      admin: Awaited<ReturnType<typeof makeAdmin>>,
      from: string,
      offset = 0,
    ) => {
      const pending = cookiesOf(await signInPassword(admin.email, from));
      return cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret, offset) },
          from,
          pending,
        ),
      );
    };
    const sessionIdOf = async (from: string, cookie: string) =>
      (await json<{ session: { id: string } }>(await send('GET', '/me', from, cookie))).session.id;

    /** An admin holding a custom role with the given permissions, globally. */
    const manager = async (
      label: string,
      permissions: string[] = ['admins.manage', 'admins.sessions.revoke'],
    ) => {
      const admin = await makeAdmin(label);
      await withAdminTx(database, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            // `admin_roles.key` takes a-z and _ only, 3–40 characters.
            key: `t_${label}_${run}`.replace(/[^a-z]/g, (ch) =>
              /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
            ),
            name: 'Test sessions',
            description: 'Synthetic role for session tests',
          })
          .returning({ id: adminRoles.id });
        testRoleIds.push(role!.id);
        await tx
          .insert(adminRolePermissions)
          .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
        await tx.insert(adminUserRoles).values({ adminId: admin.adminId, roleId: role!.id });
      });
      return admin;
    };

    test('list: needs admins.manage and step-up; filters by admin and live', async () => {
      const boss = await manager('as-list');
      const target = await makeAdmin('as-list-target');
      const plain = await makeAdmin('as-list-plain');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      const t1 = await signedIn(target, nextIp());
      await signedIn(target, nextIp(), 1);
      const ended = await sessionIdOf(from, t1);
      await send('DELETE', `/me/sessions/${ended}`, from, t1);

      const denied = await send('GET', '/admin-sessions', from, await signedIn(plain, nextIp()));
      expect(await json(denied)).toMatchObject({
        reason: 'permission',
        permission: 'admins.manage',
      });

      const all = await json<{ items: { admin_id: string; status: string }[]; has_more: boolean }>(
        await send('GET', `/admin-sessions?admin_id=${target.adminId}`, from, bossSession),
      );
      expect(all.items).toHaveLength(2);
      expect(all.items.every((s) => s.admin_id === target.adminId)).toBe(true);
      const live = await json<{ items: { status: string }[] }>(
        await send(
          'GET',
          `/admin-sessions?admin_id=${target.adminId}&live=true`,
          from,
          bossSession,
        ),
      );
      expect(live.items.map((s) => s.status)).toEqual(['live']);
      const endedOnly = await send(
        'GET',
        `/admin-sessions?admin_id=${target.adminId}&live=false`,
        from,
        bossSession,
      );
      expect(endedOnly.status).toBe(200);
      expect(
        (await json<{ items: { status: string }[] }>(endedOnly)).items.map((s) => s.status),
      ).toEqual(['revoked']);

      const page = await json<{ items: unknown[]; next_cursor: string | null }>(
        await send('GET', '/admin-sessions?limit=25', from, bossSession),
      );
      expect(page.items.length).toBeLessThanOrEqual(25);

      await withAdminTx(database, (tx) =>
        tx
          .update(adminSessions)
          .set({ reauthAt: new Date(clock.getTime() - 3_600_000) })
          .where(eq(adminSessions.adminId, boss.adminId)),
      );
      const stale = await send('GET', '/admin-sessions', from, bossSession);
      expect(stale.status).toBe(403);
      expect(await json(stale)).toMatchObject({
        reason: 'reauth_required',
        permission: 'admins.manage',
      });
    });

    test('list: each row names its admin; status keeps one state, as the row says it (GAP-MOD01-26 a, b)', async () => {
      const boss = await manager('as-status');
      const target = await makeAdmin('as-status-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      // One session in each state, written as rows: live, idle, past the 8-hour end, revoked.
      const hour = 3_600_000;
      const at = clock.getTime();
      const shapes = {
        live: { createdAt: at - hour, idle: at + 60_000, revokedAt: null },
        idle: { createdAt: at - hour, idle: at - 60_000, revokedAt: null },
        expired: { createdAt: at - 9 * hour, idle: at - hour, revokedAt: null },
        revoked: { createdAt: at - hour, idle: at + 60_000, revokedAt: new Date(at - 1000) },
      } as const;
      const ids: Record<string, string> = {};
      for (const [state, shape] of Object.entries(shapes)) {
        const [row] = await withAdminTx(database, (tx) =>
          tx
            .insert(adminSessions)
            .values({
              adminId: target.adminId,
              tokenHash: randomBytes(32),
              mfaVerifiedAt: new Date(shape.createdAt),
              createdAt: new Date(shape.createdAt),
              lastSeenAt: new Date(shape.createdAt),
              idleExpiresAt: new Date(shape.idle),
              expiresAt: new Date(shape.createdAt + 8 * hour),
              revokedAt: shape.revokedAt,
              revokeReason: shape.revokedAt ? 'sign_out' : null,
            })
            .returning({ id: adminSessions.id }),
        );
        ids[state] = row!.id;
      }
      type Row = {
        id: string;
        status: string;
        admin_id: string;
        admin_display_name: string;
        admin_email_masked: string;
      };
      const list = async (query: string) => {
        const res = await send(
          'GET',
          `/admin-sessions?admin_id=${target.adminId}${query}`,
          from,
          bossSession,
        );
        expect(res.status).toBe(200);
        return (await json<{ items: Row[] }>(res)).items;
      };

      const all = await list('');
      expect(all).toHaveLength(4);
      // The name is the admin's own row, on every row; the caller's name is not it.
      expect(all.map((row) => row.admin_display_name)).toEqual(Array(4).fill('as-status-target'));
      // The e-mail is masked (GAP-MOD01-28): its first letter and domain, never the address.
      expect(all.map((row) => row.admin_email_masked)).toEqual(Array(4).fill('a***@1minit.com'));
      expect(JSON.stringify(all)).not.toContain(target.email);
      const own = await json<{ items: Row[] }>(
        await send('GET', `/admin-sessions?admin_id=${boss.adminId}`, from, bossSession),
      );
      expect(own.items.map((row) => row.admin_display_name)).toEqual(['as-status']);

      // Each filter returns exactly the session in that state, and the row says the same state:
      // the SQL of the filter and `sessionState` agree.
      for (const state of ['live', 'idle', 'expired', 'revoked']) {
        const rows = await list(`&status=${state}`);
        expect(rows.map((row) => [row.id, row.status])).toEqual([[ids[state]!, state]]);
      }
      // Filters are joined with "and".
      expect(await list('&live=false&status=live')).toEqual([]);
      expect((await list('&live=false&status=idle')).map((row) => row.id)).toEqual([ids.idle!]);
      // Without the admin, the filter still holds for every row of the page.
      const anyone = await json<{ items: Row[] }>(
        await send('GET', '/admin-sessions?status=expired&limit=100', from, bossSession),
      );
      expect(anyone.items.map((row) => row.id)).toContain(ids.expired!);
      expect(anyone.items.every((row) => row.status === 'expired')).toBe(true);

      const unknown = await send('GET', '/admin-sessions?status=locked', from, bossSession);
      expect(unknown.status).toBe(422);
    });

    test(
      'end my other sessions: all but this one, no step-up, a key, one audit entry (TRX-113)',
      async () => {
        const admin = await makeAdmin('as-others');
        const bystander = await makeAdmin('as-others-by');
        const [a, b, c] = [nextIp(), nextIp(), nextIp()];
        const first = await signedIn(admin, a);
        const second = await signedIn(admin, b, 1);
        const keep = await signedIn(admin, c, -1);
        const keepId = await sessionIdOf(c, keep);
        const other = await signedIn(bystander, nextIp());
        // Someone with the password is between the password and the factor.
        const pendingIp = nextIp();
        const pending = cookiesOf(await signInPassword(admin.email, pendingIp));
        // No step-up is asked for: the window of the asking session is long past.
        await withAdminTx(database, (tx) =>
          tx
            .update(adminSessions)
            .set({ reauthAt: new Date(clock.getTime() - 3_600_000) })
            .where(eq(adminSessions.id, keepId)),
        );

        const noKey = await app.request('/admin/v1/me/sessions/revoke-others', {
          method: 'POST',
          headers: { 'cf-connecting-ip': c, cookie: keep },
        });
        expect(noKey.status).toBe(400);
        expect(await json(noKey)).toMatchObject({ reason: 'idempotency_key_required' });
        expect((await send('GET', '/me', a, first)).status).toBe(200);

        const key = crypto.randomUUID();
        const mark = await auditMark(admin.adminId);
        const ended = await send('POST', '/me/sessions/revoke-others', c, keep, undefined, key);
        expect(ended.status).toBe(200);
        expect(await json(ended)).toEqual({ revoked: 2 });
        // One row for the request, none per ended session.
        expect(await auditSince(admin.adminId, mark)).toEqual(['admin.sessions.revoke_all']);
        for (const [from, cookie] of [
          [a, first],
          [b, second],
        ] as const) {
          const gone = await send('GET', '/me', from, cookie);
          expect(gone.status).toBe(401);
          expect(await json(gone)).toMatchObject({ reason: 'session_expired', cause: 'revoked' });
        }
        // The asking session and another admin's session are untouched.
        expect((await send('GET', '/me', c, keep)).status).toBe(200);
        expect((await send('GET', '/me', a, other)).status).toBe(200);
        // The sign-in that was half-way cannot finish.
        const factor = await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret, 2) },
          pendingIp,
          pending,
        );
        expect(factor.status).toBe(401);

        const rows = await database.db
          .select({ id: adminSessions.id, reason: adminSessions.revokeReason })
          .from(adminSessions)
          .where(eq(adminSessions.adminId, admin.adminId));
        expect(rows.filter((row) => row.reason === 'sign_out_others')).toHaveLength(2);
        expect(rows.find((row) => row.id === keepId)?.reason).toBeNull();

        // The replay answers the same and ends nothing more; a new key finds nothing to end.
        const replay = await send('POST', '/me/sessions/revoke-others', c, keep, undefined, key);
        expect(await json(replay)).toEqual({ revoked: 2 });
        const again = await send('POST', '/me/sessions/revoke-others', c, keep);
        expect(await json(again)).toEqual({ revoked: 0 });

        // One entry per request that ran, with the count, as revoke-all writes it.
        const audit = await database.db
          .select({
            targetType: adminAuditLog.targetType,
            targetId: adminAuditLog.targetId,
            sessionId: adminAuditLog.sessionId,
            after: adminAuditLog.after,
          })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.adminId, admin.adminId),
              eq(adminAuditLog.action, 'admin.sessions.revoke_all'),
            ),
          )
          .orderBy(adminAuditLog.id);
        expect(audit).toEqual([
          {
            targetType: 'admin_user',
            targetId: admin.adminId,
            sessionId: keepId,
            after: { revoke_reason: 'sign_out_others', sessions_ended: 2 },
          },
          {
            targetType: 'admin_user',
            targetId: admin.adminId,
            sessionId: keepId,
            after: { revoke_reason: 'sign_out_others', sessions_ended: 0 },
          },
        ]);

        // Without a session: 401, as every admin operation.
        const anonymous = await app.request('/admin/v1/me/sessions/revoke-others', {
          method: 'POST',
          headers: { 'cf-connecting-ip': c, 'idempotency-key': crypto.randomUUID() },
        });
        expect(anonymous.status).toBe(401);
        // Five password steps: four sign-ins and the one left half-way.
      },
      5 * PASSWORD_STEP_CEILING_MS,
    );

    test('the sign-in log: needs audit.read; newest first; ids past 2^53 page exactly', async () => {
      const reader = await manager('log-read', ['audit.read']);
      const plain = await makeAdmin('log-plain');
      const from = nextIp();
      const readerSession = await signedIn(reader, from);

      const denied = await send(
        'GET',
        '/admin-login-attempts',
        from,
        await signedIn(plain, nextIp()),
      );
      expect(denied.status).toBe(403);
      expect(await json(denied)).toMatchObject({ reason: 'permission', permission: 'audit.read' });

      // Five rows later than any other in the table, sharing one instant, with consecutive ids
      // from just past 2^53: as JavaScript numbers several of them are the same value, so the
      // order and the cursor hold only if the id travels as text.
      const base = 2n ** 53n + BigInt(Math.floor(Math.random() * 2 ** 40)) * 16n;
      const ids = [5n, 4n, 3n, 2n, 1n].map((i) => String(base + i));
      const at = new Date(Date.UTC(2099, 0, 1) + Math.floor(Math.random() * 86_400_000));
      type Item = {
        id: string;
        created_at: string;
        admin_id: string | null;
        step: string;
        success: boolean;
        failure_reason: string | null;
        ip: string | null;
        user_agent: string | null;
      };
      type Page = { items: Item[]; next_cursor: string | null; prev_cursor: string | null };
      try {
        await withAdminTx(database, (tx) =>
          tx.execute(sql`INSERT INTO admin_login_attempts
            (id, email_hash, admin_id, ip, user_agent, step, success, failure_reason, created_at)
            OVERRIDING SYSTEM VALUE
            SELECT ${String(base)}::bigint + i, digest(${`log.${run}`}, 'sha256'), ${plain.adminId}::uuid,
                   '192.0.2.250'::inet, 'synthetic agent', 'password', false, 'wrong_password',
                   ${at.toISOString()}::timestamptz
            FROM generate_series(1, 5) AS i`),
        );
        const first = await json<Page>(
          await send('GET', '/admin-login-attempts?limit=25', from, readerSession),
        );
        expect(first.items.slice(0, 5).map((item) => item.id)).toEqual(ids);
        expect(first.items[0]).toMatchObject({
          created_at: at.toISOString(),
          admin_id: plain.adminId,
          step: 'password',
          success: false,
          failure_reason: 'wrong_password',
          ip: '192.0.2.250',
          user_agent: 'synthetic agent',
        });
        // The e-mail hash is for lockout counting; the log never returns it.
        expect(Object.keys(first.items[0]!)).not.toContain('email_hash');
        // The reader's own sign-in steps are in the log too, after the synthetic rows.
        expect(first.items.some((item) => item.admin_id === reader.adminId && item.success)).toBe(
          true,
        );
        expect(first.next_cursor === null || typeof first.next_cursor === 'string').toBe(true);

        // A cursor that names the third row: the next page starts at the fourth, exactly.
        const cursor = (id: string, toward: 'n' | 'p') =>
          Buffer.from(
            JSON.stringify({
              v: 1,
              l: 'admin.login_attempts',
              s: 'created_at',
              t: toward,
              k: String(BigInt(at.getTime()) * 1000n),
              i: id,
            }),
          ).toString('base64url');
        const after = await json<Page>(
          await send(
            'GET',
            `/admin-login-attempts?limit=25&cursor=${cursor(ids[2]!, 'n')}`,
            from,
            readerSession,
          ),
        );
        expect(after.items.slice(0, 2).map((item) => item.id)).toEqual(ids.slice(3));
        expect(after.prev_cursor).not.toBeNull();
        const before = await json<Page>(
          await send(
            'GET',
            `/admin-login-attempts?limit=25&cursor=${cursor(ids[2]!, 'p')}`,
            from,
            readerSession,
          ),
        );
        expect(before.items.map((item) => item.id)).toEqual(ids.slice(0, 2));

        // A cursor of the session list, or one with a uuid for the id, is a 422 on `cursor`.
        for (const bad of [
          cursor(crypto.randomUUID(), 'n'),
          Buffer.from(
            JSON.stringify({
              v: 1,
              l: 'admin.sessions',
              s: 'created_at',
              t: 'n',
              k: '1',
              i: crypto.randomUUID(),
            }),
          ).toString('base64url'),
        ]) {
          const refused = await send(
            'GET',
            `/admin-login-attempts?cursor=${bad}`,
            from,
            readerSession,
          );
          expect(refused.status).toBe(422);
          expect(await json(refused)).toMatchObject({ reason: 'validation' });
        }
        const sort = await send('GET', '/admin-login-attempts?sort=ip', from, readerSession);
        expect(sort.status).toBe(422);
      } finally {
        await withAdminTx(database, (tx) =>
          tx.execute(
            sql`DELETE FROM admin_login_attempts WHERE id > ${String(base)}::bigint AND id <= ${String(base + 5n)}::bigint`,
          ),
        );
      }
    });

    // GAP-MOD01-64 and -66 (TRX-201): the filters, each alone and together, keyset pages through
    // a filter, the refusals, and the admin's display name. The rows sit in one hour of a random
    // day in 2097 under an IPv6 /48 of this run, so other rows in the table, matching or not,
    // never change an answer: every query names this run's window, admin or network.
    test('the sign-in log filters: alone, together, paged; display names; refusals', async () => {
      const reader = await manager('log-filter', ['audit.read']);
      const plain = await makeAdmin('log-filter-plain');
      const a = await makeAdmin('log-filter-a', { factor: false });
      const b = await makeAdmin('log-filter-b', { factor: false });
      const c = await makeAdmin('log-filter-c', { factor: false });
      const from = nextIp();
      const readerSession = await signedIn(reader, from);

      const t = new Date(
        Date.UTC(2097, 0, 1) + Math.floor(Math.random() * 360) * 86_400_000 + 3_600_000,
      );
      const at = (seconds: number) => new Date(t.getTime() + seconds * 1000).toISOString();
      const hour = at(3600);
      // 2001:db8::/32 is for documentation (RFC 3849); the second group makes the /48 this run's.
      const net = `2001:db8:${(parseInt(run.slice(0, 4), 16) || 1).toString(16)}`;
      type Item = {
        id: string;
        created_at: string;
        admin_id: string | null;
        admin_display_name: string | null;
        step: string;
        success: boolean;
        failure_reason: string | null;
        ip: string | null;
      };
      type Page = { items: Item[]; next_cursor: string | null; prev_cursor: string | null };
      const rows: [string, string | null, string, boolean, string | null, string | null][] = [
        // key, admin, step, success, reason, ip; created at the offset in `offsets`
        ['g', a.adminId, 'password', true, null, `${net}::4`],
        ['a', a.adminId, 'password', true, null, `${net}::1`],
        ['b', a.adminId, 'mfa', false, 'wrong_totp', `${net}::2`],
        ['c', null, 'password', false, 'unknown_email', `${net}:1::5`],
        ['d', b.adminId, 'invite', false, 'invite_expired', '203.0.113.77'],
        ['e', a.adminId, 'password', false, 'wrong_password', null],
        ['f', a.adminId, 'password', true, null, `${net}::3`],
      ];
      // `g` a second before `from`, `a` at `from` (inclusive), `f` at `to` (exclusive).
      const offsets: Record<string, number> = { g: -1, a: 0, b: 1, c: 2, d: 3, e: 4, f: 3600 };
      const idOf = new Map<string, string>();
      const keysOf = (page: Page) =>
        page.items.map((item) => [...idOf].find(([, id]) => id === item.id)?.[0] ?? item.id);
      const list = async (query: string) => {
        const res = await send('GET', `/admin-login-attempts?${query}`, from, readerSession);
        expect(res.status).toBe(200);
        return json<Page>(res);
      };
      const window = `from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(hour)}`;
      try {
        await withAdminTx(database, async (tx) => {
          for (const [key, adminId, step, success, reason, ip] of rows) {
            const [row] = await tx.execute<{ id: string }>(sql`INSERT INTO admin_login_attempts
              (email_hash, admin_id, ip, user_agent, step, success, failure_reason, created_at)
              VALUES (digest(${`filter.${run}.${key}`}, 'sha256'), ${adminId}::uuid, ${ip}::inet,
                      'synthetic agent', ${step}, ${success}, ${reason},
                      ${at(offsets[key]!)}::timestamptz)
              RETURNING id::text AS id`);
            idOf.set(key, row!.id);
          }
          // Sixty steps of admin c, every second one failed, for paging through a filter.
          await tx.execute(sql`INSERT INTO admin_login_attempts
            (email_hash, admin_id, step, success, failure_reason, created_at)
            SELECT digest(${`filter.${run}.c`} || i, 'sha256'), ${c.adminId}::uuid, 'password',
                   i % 2 = 0, CASE WHEN i % 2 = 1 THEN 'wrong_password' END,
                   ${at(100)}::timestamptz + i * interval '1 second'
            FROM generate_series(1, 60) AS i`);
        });

        // The window alone: `from` inclusive, `to` exclusive, newest first. Admin c's sixty rows
        // are newer than the others; a page of 100 holds them all.
        const all = await list(`${window}&limit=100&sort=created_at:desc`);
        expect(keysOf(all).filter((key) => key.length === 1)).toEqual(['e', 'd', 'c', 'b', 'a']);
        // Each filter alone. Admin and network are this run's own, so the answer is exact.
        expect(keysOf(await list(`admin_id=${a.adminId}`))).toEqual(['f', 'e', 'b', 'a', 'g']);
        expect(keysOf(await list(`network=${encodeURIComponent(`${net}::/48`)}`))).toEqual([
          'f',
          'c',
          'b',
          'a',
          'g',
        ]);
        expect(keysOf(await list(`network=${encodeURIComponent(`${net}::2`)}`))).toEqual(['b']);
        // P-1355: a network the schema does not take is refused before any inet cast (422).
        for (const bad of ['fe80::1%eth0', '999.1.1.1', '10.0.0.0/33']) {
          const refused = await send(
            'GET',
            `/admin-login-attempts?network=${encodeURIComponent(bad)}`,
            from,
            readerSession,
          );
          expect({ bad, status: refused.status }).toEqual({ bad, status: 422 });
        }
        expect(
          keysOf(await list(`admin_id=${a.adminId}&from=${encodeURIComponent(at(0))}`)),
        ).toEqual(['f', 'e', 'b', 'a']);
        expect(keysOf(await list(`admin_id=${a.adminId}&to=${encodeURIComponent(hour)}`))).toEqual([
          'e',
          'b',
          'a',
          'g',
        ]);
        // `success` and `step` alone hold for every row they return.
        const failed = await list('success=false&limit=100');
        expect(failed.items.every((item) => !item.success)).toBe(true);
        const succeeded = await list('success=true&limit=100');
        expect(succeeded.items.every((item) => item.success)).toBe(true);
        const invites = await list('step=invite&limit=100');
        expect(invites.items.every((item) => item.step === 'invite')).toBe(true);
        // Inside the window, and together.
        const own = (page: Page) => keysOf(page).filter((key) => key.length === 1);
        expect(own(await list(`${window}&success=false&limit=100`))).toEqual(['e', 'd', 'c', 'b']);
        expect(own(await list(`${window}&success=true&limit=100`))).toEqual(['a']);
        expect(own(await list(`${window}&step=mfa&limit=100`))).toEqual(['b']);
        expect(own(await list(`${window}&step=invite&limit=100`))).toEqual(['d']);
        expect(keysOf(await list(`${window}&admin_id=${a.adminId}`))).toEqual(['e', 'b', 'a']);
        expect(
          keysOf(await list(`${window}&network=${encodeURIComponent(`${net}:1::/64`)}`)),
        ).toEqual(['c']);
        expect(
          keysOf(await list(`${window}&admin_id=${a.adminId}&success=false&step=password`)),
        ).toEqual(['e']);

        // The display name: the admin's, null with no admin, null once the admin is deleted
        // (the foreign key sets the id to null).
        const named = await list(`${window}&admin_id=${a.adminId}`);
        expect(named.items.map((item) => item.admin_display_name)).toEqual([
          'log-filter-a',
          'log-filter-a',
          'log-filter-a',
        ]);
        const anonymous = (await list(`${window}&network=${encodeURIComponent(`${net}::/48`)}`))
          .items[0]!;
        expect(anonymous).toMatchObject({ admin_id: null, admin_display_name: null });
        expect(Object.keys(anonymous)).not.toContain('email_hash');
        expect((await list(`${window}&step=invite`)).items).toContainEqual(
          expect.objectContaining({ id: idOf.get('d'), admin_display_name: 'log-filter-b' }),
        );
        await withAdminTx(database, (tx) =>
          tx.execute(sql`DELETE FROM admin_users WHERE id = ${b.adminId}::uuid`),
        );
        expect((await list(`${window}&step=invite`)).items).toContainEqual(
          expect.objectContaining({ id: idOf.get('d'), admin_id: null, admin_display_name: null }),
        );

        // Keyset pages through a filter: 30 failures of admin c, 25 then 5, and back.
        const filter = `admin_id=${c.adminId}&success=false&${window}`;
        const first = await list(`${filter}&limit=25`);
        expect(first.items).toHaveLength(25);
        expect(first.next_cursor).not.toBeNull();
        const second = await list(`${filter}&limit=25&cursor=${first.next_cursor}`);
        expect(second.items).toHaveLength(5);
        expect(second.next_cursor).toBeNull();
        const pages = [...first.items, ...second.items];
        expect(pages.every((item) => !item.success && item.admin_id === c.adminId)).toBe(true);
        expect(new Set(pages.map((item) => item.id)).size).toBe(30);
        expect(pages.map((item) => item.created_at)).toEqual(
          [...pages.map((item) => item.created_at)].sort().reverse(),
        );
        const back = await list(`${filter}&limit=25&cursor=${second.prev_cursor}`);
        expect(back.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id));
        // The cursor carries the position only: sent with other filters, it continues from that
        // position through them (here, the successes after the 25th failure).
        const moved = await list(
          `admin_id=${c.adminId}&success=true&${window}&limit=25&cursor=${first.next_cursor}`,
        );
        const edge = first.items.at(-1)!.created_at;
        expect(moved.items.length).toBeGreaterThan(0);
        expect(moved.items.every((item) => item.success && item.created_at < edge)).toBe(true);

        // Refusals: the standard validation problem, never a query.
        for (const [query, path] of [
          ['step=root', 'step'],
          ['success=yes', 'success'],
          ['admin_id=nobody', 'admin_id'],
          ['network=10.0.0.0%2F33', 'network'],
          ['network=not-a-network', 'network'],
          ['network=fe80%3A%3A1%25eth0', 'network'],
          ['from=yesterday', 'from'],
          [`from=${encodeURIComponent(hour)}&to=${encodeURIComponent(at(0))}`, 'to'],
          [`from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(0))}`, 'to'],
        ] as const) {
          const refused = await send('GET', `/admin-login-attempts?${query}`, from, readerSession);
          expect(refused.status).toBe(422);
          const body = await json<{ reason: string; errors: { path: string }[] }>(refused);
          expect(body.reason).toBe('validation');
          expect(body.errors.map((error) => error.path)).toContain(path);
        }
        // Filters do not lift the permission.
        const denied = await send(
          'GET',
          `/admin-login-attempts?admin_id=${a.adminId}&success=false`,
          from,
          await signedIn(plain, nextIp()),
        );
        expect(denied.status).toBe(403);
        expect(await json(denied)).toMatchObject({
          reason: 'permission',
          permission: 'audit.read',
        });
      } finally {
        await withAdminTx(database, (tx) =>
          tx.execute(sql`DELETE FROM admin_login_attempts
            WHERE created_at >= ${at(-60)}::timestamptz AND created_at <= ${at(3660)}::timestamptz`),
        );
      }
    });

    test('end one: a reason and a key; refused on its next request; 409 and 404', async () => {
      const boss = await manager('as-one');
      const target = await makeAdmin('as-one-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      const targetFrom = nextIp();
      const targetSession = await signedIn(target, targetFrom);
      const id = await sessionIdOf(targetFrom, targetSession);
      const reason = { reason: 'Lost laptop reported by the admin' };

      const refusedMark = await auditMark(boss.adminId);
      const noKey = await send('DELETE', `/admin-sessions/${id}`, from, bossSession, reason);
      expect(await json(noKey)).toMatchObject({ reason: 'idempotency_key_required' });
      const short = await send(
        'DELETE',
        `/admin-sessions/${id}`,
        from,
        bossSession,
        { reason: 'no' },
        crypto.randomUUID(),
      );
      expect(short.status).toBe(422);
      expect(await auditSince(boss.adminId, refusedMark)).toEqual([]);

      const mark = await auditMark(boss.adminId);
      const done = await send(
        'DELETE',
        `/admin-sessions/${id}`,
        from,
        bossSession,
        reason,
        crypto.randomUUID(),
      );
      expect(done.status).toBe(204);
      expect(await auditSince(boss.adminId, mark)).toEqual(['admin.session.revoke']);
      const gone = await send('GET', '/me', targetFrom, targetSession);
      expect(await json(gone)).toMatchObject({ reason: 'session_expired', cause: 'revoked' });
      const [row] = await database.db
        .select({ reason: adminAuditLog.reason, permission: adminAuditLog.permissionKey })
        .from(adminAuditLog)
        .where(
          and(
            eq(adminAuditLog.adminId, boss.adminId),
            eq(adminAuditLog.action, 'admin.session.revoke'),
          ),
        );
      expect(row).toEqual({ reason: reason.reason, permission: 'admins.sessions.revoke' });

      const again = await send(
        'DELETE',
        `/admin-sessions/${id}`,
        from,
        bossSession,
        reason,
        crypto.randomUUID(),
      );
      expect(again.status).toBe(409);
      const unknown = await send(
        'DELETE',
        `/admin-sessions/${crypto.randomUUID()}`,
        from,
        bossSession,
        reason,
        crypto.randomUUID(),
      );
      expect(unknown.status).toBe(404);
    });

    test('rule 5 at the route: a reason of 5 to 2,000 characters, stored whole', async () => {
      const boss = await manager('as-reason');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      let targets = 0;
      const endOne = async (reason: string) => {
        targets += 1;
        const target = await makeAdmin(`as-reason-target-${targets}`);
        const targetFrom = nextIp();
        const id = await sessionIdOf(targetFrom, await signedIn(target, targetFrom));
        const res = await send(
          'DELETE',
          `/admin-sessions/${id}`,
          from,
          bossSession,
          { reason },
          crypto.randomUUID(),
        );
        return { res, id };
      };
      const storedReason = async (sessionId: string) =>
        (
          await database.db
            .select({ reason: adminAuditLog.reason })
            .from(adminAuditLog)
            .where(
              and(
                eq(adminAuditLog.action, 'admin.session.revoke'),
                eq(adminAuditLog.targetId, sessionId),
              ),
            )
        ).map((row) => row.reason);

      for (const tooLong of ['x'.repeat(4), 'x'.repeat(2001)]) {
        const { res, id } = await endOne(tooLong);
        expect(res.status).toBe(422);
        expect(await json(res)).toMatchObject({ reason: 'validation' });
        expect(await storedReason(id)).toEqual([]);
      }
      for (const fits of ['x'.repeat(5), `${'Lost laptop. '.repeat(153)}${'x'.repeat(11)}`]) {
        const { res, id } = await endOne(fits);
        expect(res.status).toBe(204);
        expect(await storedReason(id)).toEqual([fits]);
      }
      expect(`${'Lost laptop. '.repeat(153)}${'x'.repeat(11)}`).toHaveLength(2000);
    });

    test('end all of an admin: counted once, the replay answers the same', async () => {
      const boss = await manager('as-all');
      const target = await makeAdmin('as-all-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      await signedIn(target, nextIp());
      await signedIn(target, nextIp(), 1);
      const key = crypto.randomUUID();
      const body = { admin_id: target.adminId, reason: 'Account compromised, ending everything' };
      const mark = await auditMark(boss.adminId);
      const first = await send('POST', '/admin-sessions/revoke-all', from, bossSession, body, key);
      expect(first.status).toBe(200);
      expect(await json(first)).toEqual({ revoked: 2 });
      // One row for the request, none per ended session.
      expect(await auditSince(boss.adminId, mark)).toEqual(['admin.sessions.revoke_all']);
      const replay = await send('POST', '/admin-sessions/revoke-all', from, bossSession, body, key);
      expect(await json(replay)).toEqual({ revoked: 2 });
      // The replay runs nothing: still the one row.
      expect(await auditSince(boss.adminId, mark)).toEqual(['admin.sessions.revoke_all']);
      const none = await send(
        'POST',
        '/admin-sessions/revoke-all',
        from,
        bossSession,
        { ...body, admin_id: crypto.randomUUID() },
        crypto.randomUUID(),
      );
      expect(none.status).toBe(404);
    });

    test('revoke-all ends a sign-in that has passed the password step; a later one works (GAP-MOD01-24)', async () => {
      const boss = await manager('as-pending');
      const target = await makeAdmin('as-pending-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      const sessionsOf = async () =>
        (
          await database.db
            .select({ id: adminSessions.id })
            .from(adminSessions)
            .where(eq(adminSessions.adminId, target.adminId))
        ).length;

      // The target (or someone with their password) is between the password and the factor.
      const targetIp = nextIp();
      const pending = cookiesOf(await signInPassword(target.email, targetIp));
      expect(pending).not.toBe('');
      const ended = await send(
        'POST',
        '/admin-sessions/revoke-all',
        from,
        bossSession,
        { admin_id: target.adminId, reason: 'Password known to someone else' },
        crypto.randomUUID(),
      );
      expect(await json(ended)).toEqual({ revoked: 0 });

      // The right code no longer finishes that sign-in: the same answer as an expired one.
      const factor = await call(
        '/auth/mfa/totp',
        { factor_id: target.factorId, code: code(target.secret) },
        targetIp,
        pending,
      );
      expect(factor.status).toBe(401);
      expect(await json(factor)).toMatchObject({ reason: 'unauthenticated' });
      expect(cookiesOf(factor)).toBe('');
      expect(await sessionsOf()).toBe(0);
      // Nor with a passkey: the options are refused too.
      const options = await call('/auth/mfa/webauthn/options', {}, targetIp, pending);
      expect(options.status).toBe(401);

      // A sign-in begun after the revoke-all is a new one and works.
      const session = await signedIn(target, nextIp(), 1);
      expect(session).not.toBe('');
      expect((await send('GET', '/me', from, session)).status).toBe(200);
      expect(await sessionsOf()).toBe(1);
    });

    test('revoke-all ends a sign-in waiting at the passkey step: the assertion is refused (GAP-MOD01-24)', async () => {
      const boss = await manager('as-pending-pk');
      const target = await makeAdmin('as-pending-pk-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      const targetIp = nextIp();
      // The target has a passkey, added from a session of their own.
      const targetSession = await signedIn(target, targetIp);
      const key = softwareAuthenticator(ORIGIN);
      const registration = await send(
        'POST',
        '/me/mfa/webauthn/register/options',
        targetIp,
        targetSession,
        { label: 'Laptop' },
        crypto.randomUUID(),
      );
      expect(registration.status).toBe(200);
      const added = await send(
        'POST',
        '/me/mfa/webauthn/register/verify',
        targetIp,
        targetSession,
        key.register((await registration.json()) as { challenge: string }),
        crypto.randomUUID(),
      );
      expect(added.status).toBe(201);
      const liveSessions = async () =>
        (
          await database.db
            .select({ id: adminSessions.id })
            .from(adminSessions)
            .where(and(eq(adminSessions.adminId, target.adminId), isNull(adminSessions.revokedAt)))
        ).length;
      expect(await liveSessions()).toBe(1);

      // A new sign-in has passed the password step and holds its passkey challenge.
      const pending = cookiesOf(await signInPassword(target.email, targetIp));
      const options = await call('/auth/mfa/webauthn/options', {}, targetIp, pending);
      expect(options.status).toBe(200);
      const request = (await options.json()) as { challenge: string };

      const ended = await send(
        'POST',
        '/admin-sessions/revoke-all',
        from,
        bossSession,
        { admin_id: target.adminId, reason: 'Password known to someone else' },
        crypto.randomUUID(),
      );
      expect(await json(ended)).toEqual({ revoked: 1 });

      // The right assertion for that challenge no longer finishes the sign-in.
      key.counter = 1;
      const verify = await call(
        '/auth/mfa/webauthn/verify',
        key.assert(request),
        targetIp,
        pending,
      );
      expect(verify.status).toBe(401);
      expect(await json(verify)).toMatchObject({ reason: 'unauthenticated' });
      expect(cookiesOf(verify)).toBe('');
      expect(await liveSessions()).toBe(0);

      // A sign-in begun after the revoke-all works with the same passkey.
      const laterPending = cookiesOf(await signInPassword(target.email, targetIp));
      const laterOptions = await call('/auth/mfa/webauthn/options', {}, targetIp, laterPending);
      key.counter = 2;
      const later = await call(
        '/auth/mfa/webauthn/verify',
        key.assert((await laterOptions.json()) as { challenge: string }),
        targetIp,
        laterPending,
      );
      expect(later.status).toBe(204);
      expect(await liveSessions()).toBe(1);
    });

    test('a revoke-all that lands while the factor is being checked still wins (review of #113)', async () => {
      const boss = await manager('as-inflight');
      const target = await makeAdmin('as-inflight-target');
      const from = nextIp();
      const bossSession = await signedIn(boss, from);
      const targetIp = nextIp();
      const pending = cookiesOf(await signInPassword(target.email, targetIp));

      // The factor step has read the pending sign-in and is checking the code when the
      // revoke-all runs: it finds no session to end yet.
      let revoked: unknown;
      duringFactorCheck = async () => {
        const ended = await send(
          'POST',
          '/admin-sessions/revoke-all',
          from,
          bossSession,
          { admin_id: target.adminId, reason: 'Password known to someone else' },
          crypto.randomUUID(),
        );
        revoked = await json(ended);
      };
      const factor = await call(
        '/auth/mfa/totp',
        { factor_id: target.factorId, code: code(target.secret) },
        targetIp,
        pending,
      );
      expect(revoked).toEqual({ revoked: 0 });
      // The step does not hand out the session it made: 401, no cookie, and the row is ended.
      expect(factor.status).toBe(401);
      expect(await json(factor)).toMatchObject({ reason: 'unauthenticated' });
      expect(cookiesOf(factor)).toBe('');
      const rows = await database.db
        .select({ revokedAt: adminSessions.revokedAt, reason: adminSessions.revokeReason })
        .from(adminSessions)
        .where(eq(adminSessions.adminId, target.adminId));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.revokedAt).not.toBeNull();
      expect(rows[0]?.reason).toBe('admin');
    });
  });

  describe('the admin stream (MOD-01-API-05c, rule 20)', () => {
    /** Opens `GET /stream` and collects its text until `until` appears or `ms` pass. */
    const open = async (from: string, cookie: string) => {
      const ac = new AbortController();
      const res = await app.request('/admin/v1/stream', {
        headers: { 'cf-connecting-ip': from, cookie },
        signal: ac.signal,
      });
      const reader = res.body?.getReader();
      let text = '';
      let ended = false;
      const decoder = new TextDecoder();
      // A read that outlives a timeout is kept for the next call, so no chunk is lost.
      let pending: ReturnType<NonNullable<typeof reader>['read']> | undefined;
      const read = async (until: string, ms: number) => {
        const end = Date.now() + ms;
        while (reader && !ended && !text.includes(until) && Date.now() < end) {
          pending ??= reader.read();
          const chunk = await Promise.race([
            pending,
            new Promise<null>((r) => setTimeout(() => r(null), end - Date.now())),
          ]);
          if (!chunk) break;
          pending = undefined;
          if (chunk.done) {
            ended = true;
            break;
          }
          text += decoder.decode(chunk.value);
        }
        return text;
      };
      /** True once the server has ended the stream (read until then, at most `ms`). */
      const endedWithin = async (ms: number) => {
        await read('\u0000never', ms);
        return ended;
      };
      return { res, read, endedWithin, close: () => ac.abort() };
    };
    const signedIn = async (admin: Awaited<ReturnType<typeof makeAdmin>>, offset = 0) => {
      const from = nextIp();
      const pending = cookiesOf(await signInPassword(admin.email, from));
      const cookie = cookiesOf(
        await call(
          '/auth/mfa/totp',
          { factor_id: admin.factorId, code: code(admin.secret, offset) },
          from,
          pending,
        ),
      );
      const me = await app.request('/admin/v1/me', {
        headers: { 'cf-connecting-ip': from, cookie },
      });
      return { from, cookie, id: ((await me.json()) as { session: { id: string } }).session.id };
    };

    test('ending a session tells its open tab within the request, and only that tab', async () => {
      const admin = await makeAdmin('st-own');
      const a = await signedIn(admin);
      const b = await signedIn(admin, 1);
      const tabA = await open(a.from, a.cookie);
      const tabB = await open(b.from, b.cookie);
      expect(tabA.res.status).toBe(200);
      expect(tabA.res.headers.get('content-type')).toContain('text/event-stream');
      await tabA.read(': open', 1000);
      await tabB.read(': open', 1000);

      const ended = await app.request(`/admin/v1/me/sessions/${a.id}`, {
        method: 'DELETE',
        headers: {
          'cf-connecting-ip': b.from,
          cookie: b.cookie,
          'idempotency-key': crypto.randomUUID(),
        },
      });
      expect(ended.status).toBe(204);
      const text = await tabA.read('event: session.revoked', 2000);
      expect(text).toContain('event: session.revoked');
      const data = JSON.parse(/data: (.*)/.exec(text)![1]!) as { type: string; data: unknown };
      expect(data).toMatchObject({ type: 'session.revoked', data: {} });
      expect(await tabB.read('session.revoked', 300)).not.toContain('session.revoked');
      // The revoked tab has nothing more to hear: its stream ends.
      expect(await tabA.endedWithin(1000)).toBe(true);
      tabA.close();
      tabB.close();

      // An ended session cannot open a stream.
      const again = await app.request('/admin/v1/stream', {
        headers: { 'cf-connecting-ip': a.from, cookie: a.cookie },
      });
      expect(again.status).toBe(401);
      expect(await again.json()).toMatchObject({ reason: 'session_expired', cause: 'revoked' });
    });

    test('ending my other sessions tells their tabs, not the tab that asked (TRX-113)', async () => {
      const admin = await makeAdmin('st-others');
      const a = await signedIn(admin);
      const b = await signedIn(admin, 1);
      const tabA = await open(a.from, a.cookie);
      const tabB = await open(b.from, b.cookie);
      await tabA.read(': open', 1000);
      await tabB.read(': open', 1000);
      const ended = await app.request('/admin/v1/me/sessions/revoke-others', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': b.from,
          cookie: b.cookie,
          'idempotency-key': crypto.randomUUID(),
        },
      });
      expect(await ended.json()).toEqual({ revoked: 1 });
      expect(await tabA.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      expect(await tabB.read('session.revoked', 300)).not.toContain('session.revoked');
      expect(await tabA.endedWithin(1000)).toBe(true);
      tabA.close();
      tabB.close();
    });

    test('a password change ends the other tabs: they hear it, the changing tab does not', async () => {
      const admin = await makeAdmin('st-pw');
      const a = await signedIn(admin);
      const b = await signedIn(admin, 1);
      const tabA = await open(a.from, a.cookie);
      const tabB = await open(b.from, b.cookie);
      await tabA.read(': open', 1000);
      await tabB.read(': open', 1000);
      const changed = await app.request('/admin/v1/me/password', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': b.from,
          cookie: b.cookie,
          'content-type': 'application/json',
          'idempotency-key': crypto.randomUUID(),
        },
        body: JSON.stringify({ password: 'A brand new passphrase for tests 42' }),
      });
      expect(changed.status).toBe(204);
      expect(await tabA.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      expect(await tabB.read('session.revoked', 300)).not.toContain('session.revoked');
      tabA.close();
      tabB.close();
    });
    const send = (
      method: string,
      path: string,
      who: { from: string; cookie: string },
      body?: unknown,
      key?: string,
    ) =>
      app.request(`/admin/v1${path}`, {
        method,
        headers: {
          'cf-connecting-ip': who.from,
          cookie: who.cookie,
          // A test of another admin's sessions passes its own key or none; the caller's own
          // writes under `/me` always need one (GAP-MOD01-19 d).
          ...(key
            ? { 'idempotency-key': key }
            : method !== 'GET' && path.startsWith('/me/')
              ? { 'idempotency-key': crypto.randomUUID() }
              : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    /** A custom role with `permissions`, granted in one scope. */
    const grant = async (
      adminId: string,
      label: string,
      permissions: string[],
      scope: { kind: 'global' | 'country'; value?: string } = { kind: 'global' },
    ) =>
      withAdminTx(database, async (tx) => {
        const [role] = await tx
          .insert(adminRoles)
          .values({
            key: `s_${label}_${run}`.replace(/[^a-z]/g, (ch) =>
              /[0-9]/.test(ch) ? String.fromCharCode(97 + Number(ch)) : '_',
            ),
            name: 'Stream test',
            description: 'Synthetic role for stream tests',
          })
          .returning({ id: adminRoles.id });
        testRoleIds.push(role!.id);
        await tx
          .insert(adminRolePermissions)
          .values(permissions.map((permissionKey) => ({ roleId: role!.id, permissionKey })));
        await tx.insert(adminUserRoles).values({
          adminId,
          roleId: role!.id,
          scopeKind: scope.kind,
          ...(scope.value ? { scopeValue: scope.value } : {}),
        });
      });

    test('sign-out tells another tab of the same session, and its stream ends', async () => {
      const admin = await makeAdmin('st-out');
      const a = await signedIn(admin);
      const tab = await open(a.from, a.cookie);
      await tab.read(': open', 1000);
      expect((await send('POST', '/auth/sign-out', a, {})).status).toBe(204);
      expect(await tab.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      expect(await tab.endedWithin(1000)).toBe(true);
      tab.close();
    });

    test("another admin's revoke and revoke-all reach the target's tabs (rule 21)", async () => {
      const boss = await makeAdmin('st-boss');
      await grant(boss.adminId, 'st-boss', ['admins.manage', 'admins.sessions.revoke']);
      const target = await makeAdmin('st-target');
      const b = await signedIn(boss);
      const t1 = await signedIn(target);
      const t2 = await signedIn(target, 1);
      const tab1 = await open(t1.from, t1.cookie);
      const tab2 = await open(t2.from, t2.cookie);
      await tab1.read(': open', 1000);
      await tab2.read(': open', 1000);
      const reason = { reason: 'Reported lost device, ending it' };
      const one = await send('DELETE', `/admin-sessions/${t1.id}`, b, reason, crypto.randomUUID());
      expect(one.status).toBe(204);
      expect(await tab1.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      expect(await tab2.read('session.revoked', 300)).not.toContain('session.revoked');
      const all = await send(
        'POST',
        '/admin-sessions/revoke-all',
        b,
        { admin_id: target.adminId, ...reason },
        crypto.randomUUID(),
      );
      expect(await all.json()).toEqual({ revoked: 1 });
      expect(await tab2.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      tab1.close();
      tab2.close();
    });

    test('removing a factor ends the other tabs, which hear it', async () => {
      const admin = await makeAdmin('st-factor');
      const a = await signedIn(admin);
      const b = await signedIn(admin, 1);
      const key = softwareAuthenticator(ORIGIN);
      const options = await send('POST', '/me/mfa/webauthn/register/options', b, { label: 'Key' });
      const created = await send(
        'POST',
        '/me/mfa/webauthn/register/verify',
        b,
        key.register((await options.json()) as { challenge: string }),
      );
      const factor = (await created.json()) as { id: string };
      const tabA = await open(a.from, a.cookie);
      await tabA.read(': open', 1000);
      expect((await send('DELETE', `/me/mfa/${factor.id}`, b)).status).toBe(204);
      expect(await tabA.read('event: session.revoked', 2000)).toContain('event: session.revoked');
      tabA.close();
    });

    test('events for every admin: global holders only, read from the tables', async () => {
      const global = await makeAdmin('st-global');
      const scoped = await makeAdmin('st-scoped');
      const none = await makeAdmin('st-none');
      await grant(global.adminId, 'st-global', ['admins.manage']);
      await grant(scoped.adminId, 'st-scoped', ['admins.manage'], { kind: 'country', value: 'NG' });
      const event = {
        type: 'approval.created',
        data: {},
        permission: 'admins.manage',
        at: clock.toISOString(),
      };
      const principal = async (admin: Awaited<ReturnType<typeof makeAdmin>>) => ({
        adminId: admin.adminId,
        sessionId: (await signedIn(admin)).id,
      });
      expect(await access.streamFilter.canReceive(await principal(global), event)).toBe(true);
      expect(await access.streamFilter.canReceive(await principal(scoped), event)).toBe(false);
      expect(await access.streamFilter.canReceive(await principal(none), event)).toBe(false);
    });
  });
});
