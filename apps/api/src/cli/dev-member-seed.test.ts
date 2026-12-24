import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
  createSessionTokens,
} from '../modules/member-identity';
import {
  birthDateYearsBefore,
  DEFAULT_EMAIL,
  handoffLink,
  runDevMemberSeed,
  type Io,
} from './dev-member-seed';

// The local member seed (P-0667, TRX-447). The refusals need no services; the rest writes members
// under @example.test addresses unique to the run and removes them afterwards.

const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl);
// In CI a missing service must fail the run, never skip it (GAP-STD01-09).
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'The member seed tests need DATABASE_URL, ADMIN_DATABASE_URL and REDIS_URL in CI',
  );
}

/** Captures what the command prints. */
const capture = () => {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l) };
  return { io, out, err };
};

const LOCAL_SOURCE = {
  APP_ENV: 'local',
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  ADMIN_DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('dev-member-seed refusals (P-0667)', () => {
  test('anything but an @example.test address: exit 2, nothing printed on stdout', async () => {
    for (const email of ['someone@gmail.com', 'dev@console.test', 'a@example.com', '']) {
      const { io, out, err } = capture();
      expect(await runDevMemberSeed(['--email', email], LOCAL_SOURCE, io)).toBe(2);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('usage: member:dev-seed');
    }
  });

  test('a wrong status or step: exit 2', async () => {
    for (const argv of [
      ['--status', 'banned'],
      ['--status', 'active', '--step', '5'],
      ['--status', 'onboarding', '--step', '2'],
      ['--status', 'onboarding', '--step', '11'],
      ['--status', 'onboarding', '--step', '4.5'],
      ['--unknown', 'x'],
    ]) {
      const { io, out } = capture();
      expect(await runDevMemberSeed(argv, LOCAL_SOURCE, io)).toBe(2);
      expect(out).toEqual([]);
    }
  });

  test('outside APP_ENV=local: exit 1 before any connection', async () => {
    for (const appEnv of ['staging', 'production', 'dev', undefined]) {
      const { io, out, err } = capture();
      const source = {
        ...LOCAL_SOURCE,
        APP_ENV: appEnv,
        DATABASE_URL: 'postgres://x@db.invalid/x',
      };
      expect(await runDevMemberSeed([], source, io)).toBe(1);
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('this tool runs only with APP_ENV=local');
    }
  });

  test('a member database that is not on this machine: exit 1', async () => {
    const { io, out, err } = capture();
    const source = { ...LOCAL_SOURCE, DATABASE_URL: 'postgres://u:p@db.example.com:5432/db' };
    expect(await runDevMemberSeed([], source, io)).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain(
      'refused: DATABASE_URL points at db.example.com; only localhost or 127.0.0.1',
    );
  });

  test('the link carries the token for the app scheme; the birth date is relative', () => {
    expect(handoffLink('abc_-123')).toBe('oneminitman://dev-session?rt=abc_-123');
    expect(birthDateYearsBefore(new Date('2026-12-20T10:00:00Z'), 30)).toBe('1996-12-20');
    expect(DEFAULT_EMAIL).toEndWith('@example.test');
  });
});

describe.skipIf(!ready)('dev-member-seed on PostgreSQL (P-0667)', () => {
  let database: Database;
  let admin: Database;
  let redis: RedisClient;
  let sessions: ReturnType<typeof createSessionTokens>;
  const run = crypto.randomUUID().replaceAll('-', '').slice(0, 10);
  const emails: string[] = [];
  const addressOf = (tag: string) => {
    const email = `seed.${tag}.${run}@example.test`;
    emails.push(email);
    return email;
  };

  const seed = async (argv: string[]) => {
    const { io, out, err } = capture();
    const code = await runDevMemberSeed(argv, process.env, io);
    const token = /^oneminitman:\/\/dev-session\?rt=([A-Za-z0-9_-]{43})$/.exec(out[0] ?? '')?.[1];
    return { code, out, err, token };
  };

  const memberOf = async (email: string) => {
    const [row] = await admin.db.execute<{
      id: string;
      status: string;
      onboarding_step: number;
      first_name: string | null;
      onboarding_completed_at: string | null;
      draft: Record<string, string> | null;
      has_profile: boolean;
      role_history: number;
    }>(sql`
      SELECT u.id::text AS id, u.status::text AS status, u.onboarding_step, u.first_name,
             u.onboarding_completed_at::text AS onboarding_completed_at,
             u.onboarding_draft AS draft,
             EXISTS (SELECT 1 FROM profiles p WHERE p.user_id = u.id) AS has_profile,
             (SELECT count(*)::int FROM role_history r WHERE r.user_id = u.id) AS role_history
        FROM users u WHERE u.email = ${email}`);
    return row;
  };

  /** The token works the way the app uses it: one refresh gives a pair for that member. */
  const refreshesFor = async (token: string, memberId: string) => {
    const outcome = await sessions.refresh(token);
    if ('refused' in outcome) return false;
    const [row] = await admin.db.execute<{ user_id: string }>(
      sql`SELECT user_id::text AS user_id FROM sessions WHERE id = ${outcome.sessionId}::uuid`,
    );
    return row?.user_id === memberId;
  };

  beforeAll(() => {
    database = createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 2 });
    admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 });
    redis = new RedisClient(redisUrl!);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const access = createAccessTokens(
      accessTokenKeysFromEnv({
        JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
        JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
      })!,
      accessTokenIssuer('local'),
    );
    sessions = createSessionTokens({ database, redis, access });
  });

  afterAll(async () => {
    if (emails.length > 0) {
      const list = sql.join(
        emails.map((e) => sql`${e}`),
        sql`, `,
      );
      // Under the shared-tables lock, as the other suites deleting users do (P-0193).
      await withSharedTablesLock(
        () => admin.db.execute(sql`DELETE FROM users WHERE email IN (${list})`),
        adminUrl,
      );
    }
    redis.close();
    await Promise.all([database.close(), admin.close()]);
  });

  test('active: a finished, synthetic member; stdout is the link alone; the token refreshes', async () => {
    const email = addressOf('active');
    const seeded = await seed(['--email', email]);
    expect(seeded.code).toBe(0);
    expect(seeded.out).toHaveLength(1);
    expect(seeded.token).toBeDefined();
    // The token is on stdout only: nothing on stderr carries it.
    expect(seeded.err.join('\n')).not.toContain(seeded.token!);

    const member = await memberOf(email);
    expect(member).toMatchObject({
      status: 'active',
      onboarding_step: 10,
      first_name: 'Dev',
      draft: null,
      has_profile: true,
      role_history: 1,
    });
    expect(member!.onboarding_completed_at).not.toBeNull();
    // Stored as its digest only, as every refresh token is (read as the API reads it).
    const [stored] = await database.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM refresh_tokens
       WHERE token_hash = ${createHash('sha256').update(seeded.token!).digest()}`);
    expect(stored!.n).toBe(1);
    expect(await refreshesFor(seeded.token!, member!.id)).toBe(true);
  });

  test('the location is saved as PUT /v1/me/location saves it: Lagos, and NG on users too (P-0948)', async () => {
    const email = addressOf('where');
    expect((await seed(['--email', email])).code).toBe(0);
    const [row] = await admin.db.execute<{
      home: string | null;
      profile: string | null;
      city: string | null;
      has_city: boolean;
    }>(sql`
      SELECT u.country::text AS home, p.country::text AS profile, p.city_name AS city,
             p.city_id IS NOT NULL AS has_city
        FROM users u JOIN profiles p ON p.user_id = u.id WHERE u.email = ${email}`);
    // users.country is what GET /v1/me and GD2 read; the seed once left it empty (P-0949).
    expect(row).toEqual({ home: 'NG', profile: 'NG', city: 'Lagos', has_city: true });
  });

  test('a second run reuses the member and opens a second session', async () => {
    const email = addressOf('again');
    const first = await seed(['--email', email]);
    const second = await seed(['--email', email]);
    expect([first.code, second.code]).toEqual([0, 0]);
    expect(second.token).not.toBe(first.token);
    expect(second.err.join('\n')).toContain(`Reused ${email}`);
    const member = await memberOf(email);
    expect(member!.role_history).toBe(1);
    expect(await refreshesFor(first.token!, member!.id)).toBe(true);
    expect(await refreshesFor(second.token!, member!.id)).toBe(true);
  });

  test('onboarding at a step: only the answers before it, no profile before C4', async () => {
    const email = addressOf('step6');
    const seeded = await seed(['--email', email, '--status', 'onboarding', '--step', '6']);
    expect(seeded.code).toBe(0);
    const member = await memberOf(email);
    expect(member).toMatchObject({
      status: 'onboarding',
      onboarding_step: 6,
      first_name: 'Dev',
      has_profile: false,
      role_history: 0,
    });
    expect(Object.keys(member!.draft ?? {}).sort()).toEqual(['birth_date', 'birth_date_locked_at']);
    expect(await refreshesFor(seeded.token!, member!.id)).toBe(true);
  });

  test('onboarding at the first session step and past C4', async () => {
    const early = addressOf('step3');
    expect((await seed(['--email', early, '--status', 'onboarding'])).code).toBe(0);
    expect(await memberOf(early)).toMatchObject({
      status: 'onboarding',
      onboarding_step: 3,
      first_name: null,
      draft: null,
      has_profile: false,
    });

    const late = addressOf('step9');
    expect((await seed(['--email', late, '--status', 'onboarding', '--step', '9'])).code).toBe(0);
    expect(await memberOf(late)).toMatchObject({
      status: 'onboarding',
      onboarding_step: 9,
      draft: null,
      has_profile: true,
      role_history: 0,
    });
  });

  test('a database that reports a hosted environment: refused, exit 1, nothing written', async () => {
    const email = addressOf('hosted');
    const { io, out, err } = capture();
    const before = await admin.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM sessions`,
    );
    const code = await runDevMemberSeed(
      ['--email', email],
      process.env,
      io,
      () => new Date(),
      async () => 'staging',
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('the database reports app_env() = staging');
    expect(await memberOf(email)).toBeUndefined();
    const after = await admin.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM sessions`,
    );
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  test('another status for an existing address: refused, exit 1, the member unchanged', async () => {
    const email = addressOf('mixed');
    expect((await seed(['--email', email, '--status', 'onboarding'])).code).toBe(0);
    const refused = await seed(['--email', email]);
    expect(refused.code).toBe(1);
    expect(refused.out).toEqual([]);
    expect(refused.err.join('\n')).toContain('is already onboarding');
    expect(await memberOf(email)).toMatchObject({ status: 'onboarding', onboarding_step: 3 });
  });
});
