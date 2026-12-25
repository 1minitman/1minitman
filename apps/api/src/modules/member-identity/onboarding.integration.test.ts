import { createDatabase } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync } from 'node:crypto';
import postgres from 'postgres';
import { sessionDenyKey } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createTestNotifications } from '../notifications';
import type { OnboardingInput } from './application/onboarding';
import { entitlementCacheKey, postgresOnboardingStore } from './infrastructure/onboarding-store';
import { postgresSignupAccounts } from './infrastructure/signup-store';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from './infrastructure/token-access';
import { createSessionTokens } from './infrastructure/token-sessions';
import { createOnboardingModule } from './signup-module';

// MOD-03-API-03b on the local PostgreSQL and Redis, migrated through 0026 (the profiles INSERT
// policy, GAP-MOD03-52). Accounts are opened as `email/verify` opens them; every row and key is
// made unique per run and removed afterwards.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
// Clean-up only: `consent_records` is append-only, so its synthetic rows go as the erasure job
// removes rows, with the owner login and the triggers off for the statement.
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl && ownerUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Onboarding tests need DATABASE_URL, ADMIN_DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 })
  : null;
// Set-up, checks and clean-up only: the admin login bypasses row-level security.
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);

const emails = new Set<string>();
const deviceHashes = new Set<string>();
const redisKeys = new Set<string>();
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

afterAll(async () => {
  if (ready) {
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`DELETE FROM consent_records
                 WHERE user_id IN (SELECT id FROM users WHERE email = ANY(${[...emails]}))`;
    });
    await owner.end();
    for (const email of emails) {
      // Hits keep their row when the user goes (ON DELETE SET NULL), so they go first.
      await admin!.db.execute(sql`
        DELETE FROM abuse_rule_hits
         WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`);
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin!.db.execute(sql`DELETE FROM users WHERE email = ${email}`),
        adminUrl,
      );
    }
    for (const hash of deviceHashes) {
      await admin!.db.execute(
        sql`DELETE FROM age_gate_blocks WHERE device_hash = ${Buffer.from(hash, 'hex')}`,
      );
    }
    for (const key of redisKeys) await redis!.del(key);
  }
  redis?.close();
  await Promise.all([database?.close(), admin?.close()]);
});

let n = 0;
/** An account in onboarding at step 3, with its device and session, as `email/verify` leaves it. */
const openAccount = async () => {
  n += 1;
  const email = `onboarding.${run}.${n}@example.test`;
  const deviceHash = sha(`install-${run}-${n}`);
  emails.add(email);
  deviceHashes.add(deviceHash);
  const sessions = createSessionTokens({ database: database!, redis: redis!, access });
  await postgresSignupAccounts(database!, sessions).open({
    clientKind: 'app',
    email,
    locale: 'en',
    deviceHash,
    platform: 'android',
    verdict: 'unavailable',
    ip: '192.0.2.30',
  });
  const [row] = await admin!.db.execute<{ member: string; session: string }>(sql`
    SELECT u.id::text AS member, s.id::text AS session
      FROM users u JOIN sessions s ON s.user_id = u.id WHERE u.email = ${email}`);
  redisKeys.add(sessionDenyKey(row!.session));
  redisKeys.add(entitlementCacheKey(row!.member));
  return {
    email,
    deviceHash,
    caller: { memberId: row!.member, sessionId: row!.session, clientKind: 'app' },
  };
};

const module = () =>
  createOnboardingModule({
    database: database!,
    redis: redis!,
    breach: { isBreached: () => Promise.resolve(false) },
    outbox: createTestNotifications().notifications.outbox,
    logger,
  });

const ADULT = '1996-07-14';
const UP_TO_C3: OnboardingInput[] = [
  { step: 'name', firstName: ' Ada ', lastName: 'Lovelace' },
  { step: 'password', password: 'correct horse battery' },
  { step: 'birth_date', birthDate: ADULT },
  { step: 'gender', gender: 'woman' },
  { step: 'interested_in', interestedIn: 'men' },
];

const userRow = async (memberId: string) => {
  const [row] = await admin!.db.execute<{
    status: string;
    step: number;
    first_name: string | null;
    last_name: string | null;
    draft: Record<string, string> | null;
    completed: boolean;
  }>(sql`
    SELECT status::text AS status, onboarding_step AS step, first_name, last_name,
           onboarding_draft AS draft, onboarding_completed_at IS NOT NULL AS completed
      FROM users WHERE id = ${memberId}::uuid`);
  return row;
};

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof ProblemError ? error.code : error),
  );

describe.skipIf(!ready)('onboarding on PostgreSQL and Redis (MOD-03-API-03b)', () => {
  test('E3 to C4: names, password, draft, then the profile under row-level security', async () => {
    const { caller } = await openAccount();
    const onboarding = module();
    const steps: number[] = [];
    for (const input of UP_TO_C3) steps.push((await onboarding.save(caller, input)).step);
    expect(steps).toEqual([4, 5, 6, 7, 8]);
    expect(await userRow(caller.memberId)).toMatchObject({
      status: 'onboarding',
      step: 8,
      first_name: 'Ada',
      last_name: 'Lovelace',
      draft: { birth_date: ADULT, gender: 'woman', interested_in: 'men' },
    });
    const [password] = await database!.db.execute<{ hash: string }>(sql`
      SELECT password_hash AS hash FROM password_credentials WHERE user_id = ${caller.memberId}::uuid`);
    expect(password!.hash.startsWith('$argon2id$')).toBe(true);

    expect(await onboarding.save(caller, { step: 'intention', intention: 'long_term' })).toEqual({
      step: 9,
    });
    const [profile] = await admin!.db.execute<Record<string, unknown>>(sql`
      SELECT nickname, nickname_is_default, birth_date::text AS birth_date, gender::text AS gender,
             interested_in::text AS interested_in, intention::text AS intention
        FROM profiles WHERE user_id = ${caller.memberId}::uuid`);
    expect(profile).toEqual({
      nickname: 'Ada',
      nickname_is_default: true,
      birth_date: ADULT,
      gender: 'woman',
      interested_in: 'men',
      intention: 'long_term',
    });
    expect((await userRow(caller.memberId))!.draft).toBeNull();

    // Resume: an earlier answer sent again updates the profile; the birth date stays locked.
    expect(await onboarding.save(caller, { step: 'gender', gender: 'man' })).toEqual({ step: 9 });
    expect(
      await failure(onboarding.save(caller, { step: 'birth_date', birthDate: '1990-01-01' })),
    ).toBe('illegal_state');
    const [changed] = await admin!.db.execute<{ gender: string }>(sql`
      SELECT gender::text AS gender FROM profiles WHERE user_id = ${caller.memberId}::uuid`);
    expect(changed!.gender).toBe('man');
  });

  test('completion needs C5 and C6, then activates once with N11 and a role row', async () => {
    const { caller } = await openAccount();
    const onboarding = module();
    for (const input of UP_TO_C3) await onboarding.save(caller, input);
    await onboarding.save(caller, { step: 'intention', intention: 'friends' });
    expect(await failure(onboarding.complete(caller))).toBe('onboarding_incomplete');

    // What task 4c will write: step 10, the four consents and a location.
    await admin!.db.execute(sql`
      UPDATE users SET onboarding_step = 10 WHERE id = ${caller.memberId}::uuid`);
    for (const kind of ['age_18', 'terms', 'privacy']) {
      await admin!.db.execute(sql`
        INSERT INTO consent_records (user_id, kind, action, version, screen_code)
        VALUES (${caller.memberId}::uuid, ${kind}::consent_kind_t, 'granted', '0.9', 'C5')`);
    }
    await admin!.db.execute(sql`
      UPDATE profiles SET location = ST_SetSRID(ST_MakePoint(3.38, 6.52), 4326)::geography,
                          location_source = 'city'
       WHERE user_id = ${caller.memberId}::uuid`);
    expect(await failure(onboarding.complete(caller))).toBe('onboarding_incomplete');
    // Granted then withdrawn does not count.
    await admin!.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at) VALUES
        (${caller.memberId}::uuid, 'guidelines', 'granted', '0.9', 'C5', now() - interval '1 minute'),
        (${caller.memberId}::uuid, 'guidelines', 'withdrawn', '0.9', 'C5', now())`);
    expect(await failure(onboarding.complete(caller))).toBe('onboarding_incomplete');
    await admin!.db.execute(sql`
      INSERT INTO consent_records (user_id, kind, action, version, screen_code, created_at)
      VALUES (${caller.memberId}::uuid, 'guidelines', 'granted', '0.9', 'C5', now() + interval '1 second')`);

    await redis!.set(entitlementCacheKey(caller.memberId), '{}');
    expect(await onboarding.complete(caller)).toEqual({ status: 'active' });
    expect(await onboarding.complete(caller)).toEqual({ status: 'active' });
    expect(await userRow(caller.memberId)).toMatchObject({ status: 'active', completed: true });
    expect(await redis!.exists(entitlementCacheKey(caller.memberId))).toBe(false);
    const [counts] = await admin!.db.execute<{ roles: number; n11: number; reason: string }>(sql`
      SELECT (SELECT count(*)::int FROM role_history WHERE user_id = ${caller.memberId}::uuid) AS roles,
             (SELECT count(*)::int FROM notifications
               WHERE user_id = ${caller.memberId}::uuid AND template_code = 'N11') AS n11,
             (SELECT reason FROM role_history WHERE user_id = ${caller.memberId}::uuid LIMIT 1) AS reason`);
    expect(counts).toEqual({ roles: 1, n11: 1, reason: 'signup_complete' });
    // N11's title is "Welcome to 1minitman, {name}": the row carries the first name (P-0309).
    const [n11] = await admin!.db.execute<{ params: Record<string, unknown>; name: string }>(sql`
      SELECT n.params, u.first_name AS name FROM notifications n JOIN users u ON u.id = n.user_id
       WHERE n.user_id = ${caller.memberId}::uuid AND n.template_code = 'N11'`);
    expect(n11!.name.length).toBeGreaterThan(0);
    expect(n11!.params).toEqual({ name: n11!.name });
  });

  test('rule 20: the under-18 removal is one transaction; a failure after it keeps everything', async () => {
    const { caller, deviceHash } = await openAccount();
    const store = postgresOnboardingStore(
      database!,
      createTestNotifications().notifications.outbox,
    );
    // The delete takes the cascade's locks even though it rolls back: the shared-tables lock
    // keeps it clear of partition DDL (40P01).
    const failed = await withSharedTablesLock(
      () =>
        store
          .inTransaction(caller.memberId, async (tx) => {
            expect(await tx.removeUnderAge(caller.sessionId)).toBe(true);
            throw new Error('fails after the removal');
          })
          .catch((error: unknown) => (error as Error).message),
      adminUrl,
    );
    expect(failed).toBe('fails after the removal');
    const [left] = await admin!.db.execute<{ users: number; sessions: number; blocks: number }>(sql`
      SELECT (SELECT count(*)::int FROM users WHERE id = ${caller.memberId}::uuid) AS users,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${caller.memberId}::uuid) AS sessions,
             (SELECT count(*)::int FROM age_gate_blocks
               WHERE device_hash = ${Buffer.from(deviceHash, 'hex')}) AS blocks`);
    expect(left).toEqual({ users: 1, sessions: 1, blocks: 0 });
  });

  test('under 18: account and sessions gone, device blocked 30 days, session denied', async () => {
    const { caller, deviceHash, email } = await openAccount();
    const onboarding = module();
    await onboarding.save(caller, UP_TO_C3[0]!);
    await onboarding.save(caller, UP_TO_C3[1]!);
    // The age gate deletes the account: the shared-tables lock keeps the cascade clear of
    // partition DDL (40P01).
    expect(
      await withSharedTablesLock(
        () => failure(onboarding.save(caller, { step: 'birth_date', birthDate: '2012-03-03' })),
        adminUrl,
      ),
    ).toBe('age_gate_blocked');

    const [left] = await admin!.db.execute<{ users: number; sessions: number; days: number }>(sql`
      SELECT (SELECT count(*)::int FROM users WHERE email = ${email}) AS users,
             (SELECT count(*)::int FROM sessions WHERE user_id = ${caller.memberId}::uuid) AS sessions,
             (SELECT round(extract(epoch FROM blocked_until - now()) / 86400)::int
                FROM age_gate_blocks WHERE device_hash = ${Buffer.from(deviceHash, 'hex')}) AS days`);
    expect(left).toEqual({ users: 0, sessions: 0, days: 30 });
    expect(await redis!.get(sessionDenyKey(caller.sessionId))).toBe('1');
  });

  test('the block lasts auth.age_gate_block_days, read when the device is blocked (P-1000)', async () => {
    const { caller, deviceHash } = await openAccount();
    const onboarding = module();
    await onboarding.save(caller, UP_TO_C3[0]!);
    await onboarding.save(caller, UP_TO_C3[1]!);
    const [before] = await admin!.db.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = 'auth.age_gate_block_days'`);
    await admin!.db.execute(sql`
      UPDATE remote_config SET value = '45'::jsonb WHERE key = 'auth.age_gate_block_days'`);
    try {
      expect(
        await withSharedTablesLock(
          () => failure(onboarding.save(caller, { step: 'birth_date', birthDate: '2012-03-03' })),
          adminUrl,
        ),
      ).toBe('age_gate_blocked');
    } finally {
      await admin!.db.execute(sql`
        UPDATE remote_config SET value = ${JSON.stringify(before!.value)}::jsonb
         WHERE key = 'auth.age_gate_block_days'`);
    }
    const [left] = await admin!.db.execute<{ days: number }>(sql`
      SELECT round(extract(epoch FROM blocked_until - now()) / 86400)::int AS days
        FROM age_gate_blocks WHERE device_hash = ${Buffer.from(deviceHash, 'hex')}`);
    expect(left!.days).toBe(45);
  });

  test('a key outside 1..365 blocks for the 30-day default, never for 0 days (review of #980)', async () => {
    const [before] = await admin!.db.execute<{ value: unknown }>(sql`
      SELECT value FROM remote_config WHERE key = 'auth.age_gate_block_days'`);
    try {
      for (const value of ['0', '400']) {
        await admin!.db.execute(sql`
          UPDATE remote_config SET value = ${value}::jsonb WHERE key = 'auth.age_gate_block_days'`);
        const { caller, deviceHash } = await openAccount();
        const onboarding = module();
        await onboarding.save(caller, UP_TO_C3[0]!);
        await onboarding.save(caller, UP_TO_C3[1]!);
        expect(
          await withSharedTablesLock(
            () => failure(onboarding.save(caller, { step: 'birth_date', birthDate: '2012-03-03' })),
            adminUrl,
          ),
        ).toBe('age_gate_blocked');
        const [left] = await admin!.db.execute<{ days: number }>(sql`
          SELECT round(extract(epoch FROM blocked_until - now()) / 86400)::int AS days
            FROM age_gate_blocks WHERE device_hash = ${Buffer.from(deviceHash, 'hex')}`);
        expect({ value, days: left!.days }).toEqual({ value, days: 30 });
      }
    } finally {
      await admin!.db.execute(sql`
        UPDATE remote_config SET value = ${JSON.stringify(before!.value)}::jsonb
         WHERE key = 'auth.age_gate_block_days'`);
    }
  });

  test('a reserved first name is refused and its hit recorded', async () => {
    const { caller } = await openAccount();
    const error = await module()
      .save(caller, { step: 'name', firstName: 'Support', lastName: null })
      .catch((e: unknown) => e);
    expect((error as ProblemError).details.errors?.[0]).toMatchObject({
      path: 'first_name',
      code: 'reserved',
    });
    const [hits] = await admin!.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM abuse_rule_hits h JOIN abuse_rules r ON r.id = h.rule_id
       WHERE r.key = 'reserved_names' AND h.user_id = ${caller.memberId}::uuid`);
    expect(hits!.n).toBe(1);
    expect((await userRow(caller.memberId))!.first_name).toBeNull();
  });
});
