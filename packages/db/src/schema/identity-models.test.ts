import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq, getTableName, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { createDatabase, type Database } from '../client';
import { databaseReady } from '../test-env';
import { type Tx, withAdminTx } from '../transactions';
import {
  accountLockouts,
  ageGateBlocks,
  betaInvites,
  consentRecords,
  devices,
  legalDocuments,
  loginAttempts,
  newDeviceChallenges,
  nicknameHistory,
  oauthIdentities,
  otpChallenges,
  passwordCredentials,
  passwordResets,
  phoneNumbers,
  profiles,
  refreshTokens,
  roleHistory,
  sessions,
  userSettings,
  users,
} from './index';

// The MOD-03 member-identity models read and write their tables on PostgreSQL 16
// [1MM-STD-01 §3.3 Models]. The admin login is used with app.env = staging. Every row is
// synthetic and written in a transaction that is rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const memberUrl = process.env.DATABASE_URL;
/** Tables with a column the admin login may not read (migration 0080, TRX-253). */
const ADMIN_HIDDEN_SECRETS: ReadonlySet<string> = new Set([
  'password_credentials',
  'refresh_tokens',
  'otp_challenges',
  'push_tokens',
  'payment_methods',
]);
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

const TABLES: PgTable[] = [
  users,
  passwordCredentials,
  oauthIdentities,
  phoneNumbers,
  devices,
  sessions,
  refreshTokens,
  otpChallenges,
  loginAttempts,
  accountLockouts,
  passwordResets,
  newDeviceChallenges,
  ageGateBlocks,
  roleHistory,
  profiles,
  nicknameHistory,
  userSettings,
  consentRecords,
  legalDocuments,
  betaInvites,
];

describe.skipIf(!ready)('MOD-03 identity models on PostgreSQL', () => {
  let admin: Database;
  const suffix = crypto.randomUUID().slice(0, 8);

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super('roll back the test rows');
    }
  }
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  /** The member login, for the tables whose secret columns the admin login does not read. */
  let member: Database | null = null;

  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'db-tests',
    });
    if (memberUrl) {
      member = createDatabase({ url: memberUrl, surface: 'member', appEnv: 'staging', max: 1 });
    }
  });
  afterAll(async () => {
    await admin.close();
    await member?.close();
  });

  test.each(TABLES.map((table) => [getTableName(table), table] as const))(
    '%s: every model column can be selected',
    async (name, table) => {
      // Migration 0080 (TRX-253) keeps the admin login off these tables' secret columns, so every
      // model column is selected on the member login there.
      const db = ADMIN_HIDDEN_SECRETS.has(name) && member ? member : admin;
      expect(await db.db.select().from(table).limit(0)).toEqual([]);
    },
  );

  test('users, profiles, user_settings: insert and read back with defaults', async () => {
    const email = `db-test-${suffix}@example.com`;
    const seen = await rolledBack(async (tx) => {
      const [user] = await tx.insert(users).values({ email }).returning();
      const userId = user?.id ?? '';
      await tx.insert(profiles).values({
        userId,
        nickname: 'Testa',
        birthDate: '1995-06-01',
        gender: 'woman',
        interestedIn: 'men',
        intention: 'long_term',
        location: { longitude: 3.3792, latitude: 6.5244 },
      });
      await tx.insert(userSettings).values({ userId });
      const [profile] = await tx
        .select({
          birthDate: profiles.birthDate,
          presencePref: profiles.presencePref,
          timezone: profiles.timezone,
          premiumSectionsDone: profiles.premiumSectionsDone,
          longitude: sql<number>`ST_X(${profiles.location}::geometry)`,
        })
        .from(profiles)
        .where(eq(profiles.userId, userId));
      const [settings] = await tx.select().from(userSettings).where(eq(userSettings.userId, userId));
      return { user, profile, settings };
    });

    expect(seen.user).toMatchObject({
      email,
      firstName: null,
      status: 'onboarding',
      role: 'BASIC',
      plan: 'free',
      signupPath: 'email',
      locale: 'en',
      onboardingStep: 1,
      onboardingDraft: null,
    });
    expect(seen.user?.createdAt).toBeInstanceOf(Date);
    expect(seen.profile).toMatchObject({
      birthDate: '1995-06-01',
      presencePref: 'online',
      timezone: 'Africa/Lagos',
      premiumSectionsDone: [],
    });
    expect(seen.profile?.longitude).toBeCloseTo(3.3792, 2);
    expect(seen.settings).toMatchObject({
      theme: 'system',
      quietHoursStart: '23:00:00',
      quietHoursEnd: '07:00:00',
      reduceMotion: null,
    });
    expect(await admin.db.select().from(users).where(eq(users.email, email))).toEqual([]);
  });
});
