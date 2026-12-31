import { betaInviteCodeHash, createDatabase } from '@1minitman/db';
import {
  setMemberRoleForTest,
  TEST_ADMIN_AREA_PREFIX,
  withSharedTablesLock,
} from '@1minitman/db/test-support';
import { RedisClient } from 'bun';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { createHash, generateKeyPairSync } from 'node:crypto';
import postgres from 'postgres';
import { createMemberGuards, sessionDenyKey } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createMemoryRateLimiter } from '../../platform/rate-limit';
import { ProblemError } from '../../platform/errors';
import { createLogger } from '../../platform/logger';
import { createMemberPlanChoices, postgresMemberPlanChoicesStore } from '../member-plan-choices';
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
import { mountMemberSetupRoutes } from './http/member-setup-routes';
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

  // P-1332 (TRX-1106): an address that is not one is stored as null, and the request goes on.
  test('P-1332: a malformed caller address: sign-up opens and POST /consents answers 201, storing no address', async () => {
    // Five parts: it passes the old character filter, but it is not an address.
    const bad = '192.0.2.40.1';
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
      ip: bad,
    });
    const [opened] = await admin!.db.execute<{
      session: string;
      device_ip: string | null;
      ip: string | null;
    }>(sql`
      SELECT s.id::text AS session, host(d.last_ip) AS device_ip, host(s.ip) AS ip
        FROM users u JOIN sessions s ON s.user_id = u.id JOIN devices d ON d.user_id = u.id
       WHERE u.email = ${email}`);
    redisKeys.add(sessionDenyKey(opened!.session));
    expect({ device_ip: opened!.device_ip, ip: opened!.ip }).toEqual({ device_ip: null, ip: null });

    // The consent route, with the module on PostgreSQL behind a member guard for this account.
    const { caller } = await accountAtC5();
    const app = createRouter();
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    app.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountMemberSetupRoutes(v1, {
      guards: createMemberGuards({
        tokens: {
          verify: (token) =>
            Promise.resolve(token === 'good' ? { ...caller, clientKind: 'app' as const } : null),
        },
        denyList: { isDenied: () => Promise.resolve(false) },
        recentAuth: { isRecent: () => Promise.resolve(false) },
        accountStatus: { statusOf: () => Promise.resolve('onboarding') },
      }),
      rateLimits: {
        policies: { get: () => undefined, reload: () => Promise.resolve(), loaded: true },
        limiter: createMemoryRateLimiter(),
      },
      setup: setup(),
    });
    app.route('/', v1);
    const res = await app.request('/v1/consents', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer good',
        'cf-connecting-ip': bad,
        'user-agent': 'UA/1',
      },
      body: JSON.stringify({ kind: 'age_18', action: 'granted', screen_code: 'C5' }),
    });
    expect(res.status).toBe(201);
    const rows = await admin!.db.execute<{ ip: string | null; ua: string | null }>(sql`
      SELECT host(ip) AS ip, user_agent AS ua FROM consent_records
       WHERE user_id = ${caller.memberId}::uuid AND kind = 'age_18'`);
    expect([...rows]).toEqual([{ ip: null, ua: 'UA/1' }]);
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

    // P-0949 (TRX-724, GAP-MOD03-116): the member's home country is written with their city, so
    // what reads users.country (GET /v1/me, discovery, GD2, the A35 scopes) sees it; and P-0938's
    // refusal of the member's own country now fires end to end.
    const [user] = await admin!.db.execute<{ country: string | null }>(sql`
      SELECT country::text AS country FROM users WHERE id = ${caller.memberId}::uuid`);
    expect(user!.country).toBe('NG');
    await setMemberRoleForTest(caller.memberId, { role: 'ACTIVE' });
    const choices = createMemberPlanChoices({
      store: postgresMemberPlanChoicesStore(database!, { environments: ['production', 'sandbox'] }),
    });
    const refused = await choices
      .saveInternational(caller.memberId, ['NG'])
      .catch((e: unknown) => e);
    expect([
      (refused as ProblemError).code,
      (
        (refused as ProblemError).details as {
          errors?: { path: string; code: string; message: string }[];
        }
      ).errors?.[0],
    ]).toEqual([
      'validation',
      { path: 'countries.0', code: 'not_allowed', message: 'NG is your own country' },
    ]);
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

  // P-1069 (TRX-845; P-1068 survey): redeem_beta_invite() locks the invite row (0276:26), so one
  // code shared by two sign-ups at the same moment is redeemed once; the other is refused (422).
  test('one beta invite code redeemed by two members at once: one redeems it, the other is refused validation (P-1069)', async () => {
    const code = `R-${run}`;
    const [invite] = await admin!.db.execute<{ id: string }>(sql`
      INSERT INTO beta_invites (identifier_hash, city_id, code_hash, expires_at)
      VALUES (${Buffer.from(sha(`race-${run}`), 'hex')}, ${city.beta},
              ${Buffer.from(betaInviteCodeHash(code), 'hex')}, now() + interval '1 day')
      RETURNING id::text AS id`);
    inviteIds.push(invite!.id);
    const [one, two] = [await accountAtC5('Chidi'), await accountAtC5('Dayo')];
    await grantC5(one.caller.memberId);
    await grantC5(two.caller.memberId);
    const outcomes = await Promise.all(
      [one, two].map((who) =>
        failure(
          setup().setLocation(who.caller, { source: 'city', cityId: city.beta, inviteCode: code }),
        ),
      ),
    );
    const [used] = await admin!.db.execute<{ status: string; by: string }>(sql`
      SELECT status, redeemed_by::text AS by FROM beta_invites WHERE id = ${invite!.id}::uuid`);
    const placed = [
      (await profile(one.caller.memberId)).city_id,
      (await profile(two.caller.memberId)).city_id,
    ];
    const winner = outcomes[0] === null ? one : two;
    expect({
      outcomes: outcomes.map((o) => o ?? 'redeemed').sort(),
      invite: used,
      placed: placed.filter((id) => id === city.beta).length,
    }).toEqual({
      outcomes: ['redeemed', 'validation'],
      invite: { status: 'redeemed', by: winner.caller.memberId },
      placed: 1,
    });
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

  test('re-acceptance (MOD-16-API-01b): the legal block, and POST /consents in the re-accept window only', async () => {
    // Published rows dated in the past cannot be made through the workflow (`published_at` is
    // stamped now and `ck_legal_reaccept` needs 14 days), so they are written as the owner with
    // triggers off, under a version no other file uses, and removed at the end.
    const major = 700_000 + Math.floor(Math.random() * 99_999);
    const v = (minor: number) => `${major}.${minor}`;
    const owner = postgres(ownerUrl!, { max: 1, onnotice: () => {} });
    const ids: string[] = [];
    const publishedRow = async (
      kind: string,
      locale: string,
      version: string,
      days: { published: number; reaccept: number; effective: number },
      status = 'published',
    ) => {
      const [row] = await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        return tx<{ id: string }[]>`
          INSERT INTO legal_documents (kind, locale, version, title, short_version_md, body_md,
                                       is_material_change, status, published_at, reaccept_from,
                                       effective_at, counsel_review_ref, change_summary, archived_at)
          VALUES (${kind}::legal_doc_kind_t, ${locale}::app_locale, ${version}, 'Re-accept test',
                  'Short', 'Body', true, ${status}::content_status_t,
                  now() + make_interval(days => ${days.published}),
                  now() + make_interval(days => ${days.reaccept}),
                  now() + make_interval(days => ${days.effective}),
                  'CR-TEST', 'A new section',
                  CASE WHEN ${status} = 'archived' THEN now() END)
          RETURNING id::text AS id`;
      });
      ids.push(row!.id);
      return row!.id;
    };
    try {
      // Terms in its window: asked from 3 days ago, in effect in 5 days.
      const windowed = await publishedRow('terms', 'en', v(1), {
        published: -20,
        reaccept: -3,
        effective: 5,
      });
      // Privacy asked only in 13 days: outside its window.
      const early = await publishedRow('privacy', 'en', v(2), {
        published: -1,
        reaccept: 13,
        effective: 20,
      });
      // French Guidelines in effect since yesterday, asked from 10 days ago.
      await publishedRow('guidelines', 'fr', v(3), {
        published: -30,
        reaccept: -10,
        effective: -1,
      });

      // Privacy: two published versions both past reaccept_from; the newest is the one asked
      // ('asking oldest'). A newer row that is no longer published (archived) keeps its dates but
      // is never offered ('asking unpublished'). Each row keeps ck_legal_reaccept's 14 days between
      // publish and re-accept (a CHECK holds with triggers off).
      await publishedRow('privacy', 'pcm', v(4), { published: -40, reaccept: -20, effective: -5 });
      await publishedRow('privacy', 'pcm', v(5), { published: -20, reaccept: -5, effective: 10 });
      await publishedRow(
        'privacy',
        'pcm',
        v(6),
        { published: -16, reaccept: -1, effective: 30 },
        'archived',
      );

      const { caller } = await accountAtC5();
      await grantC5(caller.memberId);
      const s = setup();
      const pendingOf = async (memberId: string) =>
        (await s.legalPending({ memberId })).pending.filter((p) =>
          p.version.startsWith(`${major}.`),
        );

      expect(await pendingOf(caller.memberId)).toEqual([
        expect.objectContaining({ kind: 'terms', version: v(1), blocking: false }),
      ]);
      const [read] = await pendingOf(caller.memberId);
      expect(new Date(read!.effective_at!).getTime()).toBeGreaterThan(Date.now());
      expect(new Date(read!.reaccept_from).getTime()).toBeLessThan(Date.now());

      const base = {
        action: 'granted' as const,
        screenCode: 'LG1',
        textHash: null,
        ip: null,
        userAgent: null,
      };
      // The pending version is accepted in its window; the one in effect still is.
      expect(
        await s.recordConsent(caller, { ...base, kind: 'terms', documentId: windowed }),
      ).toMatchObject({ kind: 'terms', version: v(1) });
      expect(
        await s.recordConsent(caller, {
          ...base,
          kind: 'terms',
          documentId: await draftId('terms'),
        }),
      ).toMatchObject({ kind: 'terms', version: '0.9' });
      // Outside its window: refused, nothing written.
      expect(
        await failure(s.recordConsent(caller, { ...base, kind: 'privacy', documentId: early })),
      ).toBe('version_not_current');
      const rows = await admin!.db.execute<{ version: string; doc: string | null }>(sql`
        SELECT version, document_id::text AS doc FROM consent_records
         WHERE user_id = ${caller.memberId}::uuid AND kind IN ('terms', 'privacy')
           AND screen_code = 'LG1' ORDER BY created_at, id`);
      expect([...rows].map((r) => r.version)).toEqual([v(1), '0.9']);
      expect(rows[0]!.doc).toBe(windowed);

      // The block reads the newest consent row of the kind (as `v_current_consents`): after the
      // later grant of 0.9 the new version is due again; accepting it clears it.
      expect((await pendingOf(caller.memberId)).map((p) => p.version)).toEqual([v(1)]);
      await s.recordConsent(caller, { ...base, kind: 'terms', documentId: windowed });
      expect(await pendingOf(caller.memberId)).toEqual([]);

      // A French member: the Guidelines version in effect and not accepted is blocking; the
      // account itself is not touched.
      const fr = await accountAtC5('Bola');
      await grantC5(fr.caller.memberId);
      await admin!.db.execute(sql`
        UPDATE users SET locale = 'fr' WHERE id = ${fr.caller.memberId}::uuid`);
      const [before] = await admin!.db.execute<{ status: string; step: number }>(sql`
        SELECT status::text AS status, onboarding_step AS step FROM users
         WHERE id = ${fr.caller.memberId}::uuid`);
      const frPending = await pendingOf(fr.caller.memberId);
      expect(frPending).toContainEqual(
        expect.objectContaining({ kind: 'guidelines', version: v(3), blocking: true }),
      );
      expect(frPending).toContainEqual(
        expect.objectContaining({ kind: 'terms', version: v(1), blocking: false }),
      );
      // A Pidgin member: of the privacy rows, only the newest published one is asked.
      const pcm = await accountAtC5('Chidi');
      await grantC5(pcm.caller.memberId);
      await admin!.db.execute(sql`
        UPDATE users SET locale = 'pcm' WHERE id = ${pcm.caller.memberId}::uuid`);
      expect(
        (await pendingOf(pcm.caller.memberId))
          .filter((p) => p.kind === 'privacy')
          .map((p) => p.version),
      ).toEqual([v(5)]);

      const [after] = await admin!.db.execute<{ status: string; step: number }>(sql`
        SELECT status::text AS status, onboarding_step AS step FROM users
         WHERE id = ${fr.caller.memberId}::uuid`);
      expect(after).toEqual(before!);
    } finally {
      await owner.begin(async (tx) => {
        await tx`SET LOCAL session_replication_role = replica`;
        await tx`DELETE FROM consent_records WHERE document_id = ANY(${`{${ids.join(',')}}`}::uuid[])`;
        await tx`DELETE FROM legal_documents WHERE id = ANY(${`{${ids.join(',')}}`}::uuid[])`;
      });
      await owner.end();
    }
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
