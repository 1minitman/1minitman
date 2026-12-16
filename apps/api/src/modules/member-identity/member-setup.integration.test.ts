import { betaInviteCodeHash, createDatabase } from '@1minitman/db';
import { TEST_ADMIN_AREA_PREFIX, withSharedTablesLock } from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync } from 'node:crypto';
import postgres from 'postgres';
import { sessionDenyKey } from '../../platform/auth';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createTestNotifications } from '../notifications';
import { entitlementCacheKey } from './infrastructure/onboarding-store';
import { postgresLegalDocuments } from './infrastructure/member-setup-store';
import { postgresSignupAccounts } from './infrastructure/signup-store';
import {
  accessTokenIssuer,
  accessTokenKeysFromEnv,
  createAccessTokens,
} from './infrastructure/token-access';
import { createSessionTokens } from './infrastructure/token-sessions';
import { createMemberSetupModule, createOnboardingModule } from './signup-module';

// MOD-03-API-03c on the local PostgreSQL and Redis, migrated through 0026, with the legal drafts
// seeded. The member calls run as app_api under row-level security. Cities are made per run far
// out in the South Atlantic, so no seeded city is within 50 km; every row and key is removed.
const databaseUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const redisUrl = process.env.REDIS_URL;
// Clean-up only: `consent_records` is append-only (as in onboarding.integration.test.ts).
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(databaseUrl && adminUrl && redisUrl && ownerUrl);
const ci = !['', 'false', '0'].includes(process.env.CI?.trim().toLowerCase() ?? '');
if (ci && !ready) {
  throw new Error(
    'Member set-up tests need DATABASE_URL, ADMIN_DATABASE_URL, DATABASE_MIGRATION_URL and REDIS_URL in CI',
  );
}

const logger = createLogger('error');
const database = ready
  ? createDatabase({ url: databaseUrl!, surface: 'member', appEnv: 'local', max: 4 })
  : null;
const admin = ready
  ? createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local', max: 2 })
  : null;
const redis = ready ? new RedisClient(redisUrl!) : null;
const run = crypto.randomUUID().replaceAll('-', '').slice(0, 12);
// Letters only: five digits in a row would be refused as contact details.
const tag = run.slice(0, 6).replace(/[0-9]/g, (d) => 'ghijklmnop'[Number(d)]!);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const access = createAccessTokens(
  accessTokenKeysFromEnv({
    JWT_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    JWT_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }).toString(),
  })!,
  accessTokenIssuer('local'),
);

const emails = new Set<string>();
const redisKeys = new Set<string>();
const cityIds: number[] = [];
const inviteIds: string[] = [];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

// A random spot per run, 2° of longitude (about 170 km) between the three cities.
const LAT = -(40 + Math.random() * 5);
const LON = -(25 + Math.random() * 5);
const city = { live: 0, beta: 0, waitlist: 0 };

const addCity = async (name: string, status: string, lat: number, lon: number) => {
  const [row] = await admin!.db.execute<{ id: number }>(sql`
    INSERT INTO cities (country, name, ascii_name, admin_area, centroid, timezone, market_status)
    VALUES ('NG', ${name}, ${`${name} ${run}`}, ${`${TEST_ADMIN_AREA_PREFIX}${run}`},
            ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326)::geography, 'Africa/Lagos', ${status})
    RETURNING id`);
  cityIds.push(row!.id);
  return row!.id;
};

beforeAll(async () => {
  if (!ready) return;
  city.live = await addCity('Testlive', 'live', LAT, LON);
  city.beta = await addCity('Testbeta', 'beta', LAT, LON + 2);
  city.waitlist = await addCity('Testwait', 'waitlist', LAT, LON + 4);
});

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
      await admin!.db.execute(sql`
        DELETE FROM abuse_rule_hits
         WHERE user_id IN (SELECT id FROM users WHERE email = ${email})`);
      // Takes the shared-tables lock: the cascade must not deadlock with partition DDL (40P01).
      await withSharedTablesLock(
        () => admin!.db.execute(sql`DELETE FROM users WHERE email = ${email}`),
        adminUrl,
      );
    }
    for (const id of inviteIds) {
      await admin!.db.execute(sql`DELETE FROM beta_invites WHERE id = ${id}::uuid`);
    }
    for (const id of cityIds) await admin!.db.execute(sql`DELETE FROM cities WHERE id = ${id}`);
    for (const key of redisKeys) await redis!.del(key);
  }
  redis?.close();
  await Promise.all([database?.close(), admin?.close()]);
});

let n = 0;
/** An account at step 9 with its profile (nickname "Ada"), as C4 leaves it. */
const accountAtC5 = async (firstName = 'Ada', stopBeforeC4 = false) => {
  n += 1;
  const email = `setup.${run}.${n}@example.test`;
  emails.add(email);
  const sessions = createSessionTokens({ database: database!, redis: redis!, access });
  await postgresSignupAccounts(database!, sessions).open({
    clientKind: 'app',
    email,
    locale: 'en',
    deviceHash: sha(`setup-${run}-${n}`),
    platform: 'android',
    verdict: 'unavailable',
    ip: '192.0.2.40',
  });
  const [row] = await admin!.db.execute<{ member: string; session: string }>(sql`
    SELECT u.id::text AS member, s.id::text AS session
      FROM users u JOIN sessions s ON s.user_id = u.id WHERE u.email = ${email}`);
  redisKeys.add(sessionDenyKey(row!.session));
  redisKeys.add(entitlementCacheKey(row!.member));
  const caller = { memberId: row!.member, sessionId: row!.session, clientKind: 'app' };
  const onboarding = createOnboardingModule({
    database: database!,
    redis: redis!,
    breach: { isBreached: () => Promise.resolve(false) },
    outbox: createTestNotifications().notifications.outbox,
    logger,
  });
  await onboarding.save(caller, { step: 'name', firstName, lastName: null });
  await onboarding.save(caller, { step: 'password', password: 'correct horse battery' });
  await onboarding.save(caller, { step: 'birth_date', birthDate: '1995-03-02' });
  await onboarding.save(caller, { step: 'gender', gender: 'woman' });
  await onboarding.save(caller, { step: 'interested_in', interestedIn: 'men' });
  if (!stopBeforeC4) await onboarding.save(caller, { step: 'intention', intention: 'long_term' });
  return { caller, email, onboarding };
};

const setup = () => createMemberSetupModule({ database: database!, logger, appEnv: 'local' });

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (error: unknown) => (error instanceof ProblemError ? error.code : error),
  );

const draftId = async (kind: string) => {
  const [row] = await admin!.db.execute<{ id: string }>(sql`
    SELECT id::text AS id FROM legal_documents
     WHERE kind::text = ${kind} AND locale = 'en' AND status = 'draft'
     ORDER BY created_at DESC, id DESC LIMIT 1`);
  return row!.id;
};

const grantC5 = async (memberId: string) => {
  const s = setup();
  const base = {
    action: 'granted' as const,
    screenCode: 'C5',
    textHash: null,
    ip: null,
    userAgent: null,
  };
  await s.recordConsent({ memberId }, { ...base, kind: 'age_18', documentId: null });
  for (const kind of ['terms', 'privacy', 'guidelines']) {
    await s.recordConsent({ memberId }, { ...base, kind, documentId: await draftId(kind) });
  }
};

const step = async (memberId: string) => {
  const [row] = await admin!.db.execute<{ step: number }>(sql`
    SELECT onboarding_step AS step FROM users WHERE id = ${memberId}::uuid`);
  return row!.step;
};

const profile = async (memberId: string) => {
  const [row] = await admin!.db.execute<{
    nickname: string;
    is_default: boolean;
    lat: number | null;
    lon: number | null;
    source: string | null;
    precise: boolean;
    city_id: number | null;
    city_name: string | null;
    country: string | null;
  }>(sql`
    SELECT nickname, nickname_is_default AS is_default,
           ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lon,
           location_source AS source, location_precise_ok AS precise, city_id, city_name,
           country::text AS country
      FROM profiles WHERE user_id = ${memberId}::uuid`);
  return row!;
};

describe.skipIf(!ready)('member set-up on PostgreSQL (MOD-03-API-03c)', () => {
  test('C5 consents under row-level security move sign-up to step 10', async () => {
    const { caller } = await accountAtC5();
    expect(await step(caller.memberId)).toBe(9);
    // Rule 21: each acceptance stores its kind, document version and time.
    const [before] = await admin!.db.execute<{ at: string }>(sql`SELECT now()::text AS at`);
    await grantC5(caller.memberId);
    expect(await step(caller.memberId)).toBe(10);
    const rows = await admin!.db.execute<{
      kind: string;
      version: string;
      doc: boolean;
      timed: boolean;
    }>(sql`
      SELECT kind::text AS kind, version, document_id IS NOT NULL AS doc,
             created_at >= ${before!.at}::timestamptz AND created_at <= now() AS timed
        FROM consent_records WHERE user_id = ${caller.memberId}::uuid ORDER BY kind::text`);
    expect([...rows]).toEqual([
      { kind: 'age_18', version: '0.9', doc: false, timed: true },
      { kind: 'guidelines', version: '0.9', doc: true, timed: true },
      { kind: 'privacy', version: '0.9', doc: true, timed: true },
      { kind: 'terms', version: '0.9', doc: true, timed: true },
    ]);
  });

  test('C6 by GPS: snapped to 0.01°, nearest live city; waitlist and nowhere are refused', async () => {
    const { caller } = await accountAtC5();
    await grantC5(caller.memberId);
    const s = setup();
    const at = (dLat: number, dLon: number, inviteCode: string | null = null) =>
      s.setLocation(caller, {
        source: 'gps',
        latitude: LAT + dLat,
        longitude: LON + dLon,
        preciseOk: true,
        inviteCode,
      });

    expect(await failure(at(1, 0))).toBe('market_waitlist'); // 111 km from any city
    expect(await failure(at(0.1, 4.05))).toBe('market_waitlist'); // next to the waitlist city
    expect((await profile(caller.memberId)).lat).toBeNull();

    const saved = await at(0.123456, 0.0789);
    expect(saved.city?.id).toBe(city.live);
    const p = await profile(caller.memberId);
    expect(p).toMatchObject({
      source: 'gps',
      precise: true,
      city_id: city.live,
      city_name: 'Testlive',
      country: 'NG',
    });
    expect(p.lat).toBeCloseTo(Math.round((LAT + 0.123456) * 100) / 100, 9);
    expect(p.lon).toBeCloseTo(Math.round((LON + 0.0789) * 100) / 100, 9);
  });

  test('a beta city redeems the invite once, in the same transaction', async () => {
    const code = `T-${run}`;
    const [invite] = await admin!.db.execute<{ id: string }>(sql`
      INSERT INTO beta_invites (identifier_hash, city_id, code_hash, expires_at)
      VALUES (${Buffer.from(sha(`id-${run}`), 'hex')}, ${city.beta},
              ${Buffer.from(betaInviteCodeHash(code), 'hex')}, now() + interval '1 day')
      RETURNING id::text AS id`);
    inviteIds.push(invite!.id);

    const one = await accountAtC5();
    await grantC5(one.caller.memberId);
    const s = setup();
    const byCity = (inviteCode: string | null) =>
      s.setLocation(one.caller, { source: 'city', cityId: city.beta, inviteCode });
    expect(await failure(byCity(null))).toBe('invite_required');
    expect(await failure(byCity('NOT-A-CODE'))).toBe('validation');
    expect((await byCity(` ${code.toLowerCase()} `)).city?.id).toBe(city.beta);
    const [used] = await admin!.db.execute<{ status: string; by: string }>(sql`
      SELECT status, redeemed_by::text AS by FROM beta_invites WHERE id = ${invite!.id}::uuid`);
    expect(used).toEqual({ status: 'redeemed', by: one.caller.memberId });
    const p = await profile(one.caller.memberId);
    expect(p).toMatchObject({ source: 'city', precise: false, city_id: city.beta });
    expect(p.lat).toBeCloseTo(Math.round(LAT * 100) / 100, 9);

    const two = await accountAtC5('Bisi');
    await grantC5(two.caller.memberId);
    expect(
      await failure(
        setup().setLocation(two.caller, { source: 'city', cityId: city.beta, inviteCode: code }),
      ),
    ).toBe('validation');
    expect((await profile(two.caller.memberId)).city_id).toBeNull();
  });

  test('a nickname change is held for the hold days; another member cannot take it', async () => {
    const one = await accountAtC5(`Zed${tag}`);
    const before = (await profile(one.caller.memberId)).nickname;
    await setup().setNickname(one.caller, `Kemi${tag}`);
    expect(await profile(one.caller.memberId)).toMatchObject({
      nickname: `Kemi${tag}`,
      is_default: false,
    });
    const [held] = await admin!.db.execute<{ nickname: string; days: number }>(sql`
      SELECT nickname, round(extract(epoch FROM held_until - used_to) / 86400)::int AS days
        FROM nickname_history WHERE user_id = ${one.caller.memberId}::uuid`);
    expect(held).toEqual({ nickname: before, days: 90 });

    const two = await accountAtC5('Tola');
    expect(await failure(setup().setNickname(two.caller, before.toUpperCase()))).toBe(
      'nickname_unavailable',
    );
  });

  test('E4 before C4: the nickname waits in the draft and C4 uses it (GAP-MOD03-53)', async () => {
    const { caller, onboarding } = await accountAtC5('Ada', true);
    await setup().setNickname(caller, `Ife${tag}`);
    const [draft] = await admin!.db.execute<{ nickname: string; source: string }>(sql`
      SELECT onboarding_draft->>'nickname' AS nickname,
             onboarding_draft->>'nickname_source' AS source
        FROM users WHERE id = ${caller.memberId}::uuid`);
    expect(draft).toEqual({ nickname: `Ife${tag}`, source: 'chosen' });
    await onboarding.save(caller, { step: 'intention', intention: 'long_term' });
    expect(await profile(caller.memberId)).toMatchObject({
      nickname: `Ife${tag}`,
      is_default: false,
    });
  });

  test('legal read: English fallback; production serves published documents only', async () => {
    const s = setup();
    const terms = await s.readLegal('terms', 'pcm');
    expect(terms).toMatchObject({ kind: 'terms', locale: 'en', version: '0.9', status: 'draft' });
    expect((await s.readLegal('terms', 'en')).id).toBe(terms.id);
    const production = postgresLegalDocuments(database!, 'production');
    const [published] = await admin!.db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM legal_documents
       WHERE kind = 'terms' AND locale = 'en' AND status = 'published'`);
    if (published!.n === 0) expect(await production.current('terms', 'en')).toBeNull();
    expect((await production.byId(terms.id))?.version).toBe('0.9');
  });
});
