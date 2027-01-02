import type { Database, Tx } from '@1minitman/db';
import { accountLockouts, otpChallenges, remoteConfig } from '@1minitman/db/schema';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type {
  CredentialConfig,
  CredentialStore,
  OtpChallenge,
} from '../application/credential-ports';
import { OTP_MAX_TTL_MINUTES } from '../domain/otp';
import { MEMBER_PASSWORD_MAX_LENGTH } from '../domain/password-rule';
import { ProblemError } from '../../../platform/errors';
import { inetOrNull } from '../../../platform/http/inet';

/** A malformed id finds nothing, rather than failing the uuid cast. */
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PostgreSQL side of the credential core (MOD-03-API-01): `otp_challenges`, `account_lockouts`
// and the three remote-config values it reads. Hashes travel as hex in the application and as
// `sha256_hash` bytes in the table. Expiry is computed in SQL from the row's own `created_at`, so
// the table's ten-minute CHECK holds whatever the API clock says.

const bytes = (hex: string) => Buffer.from(hex, 'hex');
const hex = (value: Uint8Array) => Buffer.from(value).toString('hex');

type Row = typeof otpChallenges.$inferSelect;

const toChallenge = (row: Row): OtpChallenge => ({
  id: row.id,
  purpose: row.purpose,
  channel: row.channel,
  userId: row.userId,
  destinationHash: hex(row.destinationHash),
  codeHash: row.codeHash,
  expiresAt: row.expiresAt,
  attempts: row.attempts,
  maxAttempts: row.maxAttempts,
  sends: row.sends,
  lastSentAt: row.lastSentAt,
  lockedUntil: row.lockedUntil,
  consumedAt: row.consumedAt,
  createdAt: row.createdAt,
});

const minutes = (value: number) => sql`make_interval(mins => ${value})`;

/**
 * The country of an E.164 number by `countries.dial_code` (migration 0278, P-0979): the longest
 * dial code the number starts with, when exactly one country has it; null otherwise.
 */
export const countryOfNumber = (phone: string) => sql`(
  SELECT CASE WHEN count(*) = 1 THEN min(c.iso2::text) END
    FROM countries c
   WHERE c.dial_code = (SELECT d.dial_code FROM countries d
                         WHERE starts_with(${phone}, d.dial_code)
                         ORDER BY length(d.dial_code) DESC LIMIT 1))`;

export const createCredentialStore = (database: Database): CredentialStore => {
  const { db } = database;
  return {
    async challengeById(id) {
      if (!UUID_SHAPE.test(id)) return null;
      const [row] = await db.select().from(otpChallenges).where(eq(otpChallenges.id, id)).limit(1);
      return row ? toChallenge(row) : null;
    },

    async liveChallenge(destinationHash, purpose) {
      const [row] = await db
        .select()
        .from(otpChallenges)
        .where(
          and(
            eq(otpChallenges.destinationHash, bytes(destinationHash)),
            eq(otpChallenges.purpose, purpose),
            isNull(otpChallenges.consumedAt),
          ),
        )
        .orderBy(desc(otpChallenges.createdAt))
        .limit(1);
      return row ? toChallenge(row) : null;
    },

    async createChallenge(input) {
      const [row] = await db
        .insert(otpChallenges)
        .values({
          purpose: input.purpose,
          channel: input.channel,
          userId: input.userId,
          destinationHash: bytes(input.destinationHash),
          destinationHint: input.destinationHint,
          newEmail: input.newEmail,
          codeHash: input.codeHash,
          expiresAt: sql`now() + ${minutes(Math.min(input.ttlMinutes, OTP_MAX_TTL_MINUTES))}`,
          maxAttempts: input.maxAttempts,
          deviceId: input.deviceId,
          ip: inetOrNull(input.ip),
          // GAP-MOD18-12 (P-0979): the country of the longest matching dial code, or null when
          // several countries share it (as +1 does); the number itself is not stored.
          country: input.phone === null ? null : countryOfNumber(input.phone),
        })
        .returning();
      return toChallenge(row!);
    },

    async resend(id, codeHash, ttlMinutes) {
      const [row] = await db
        .update(otpChallenges)
        .set({
          codeHash,
          sends: sql`${otpChallenges.sends} + 1`,
          lastSentAt: sql`now()`,
          expiresAt: sql`least(now() + ${minutes(ttlMinutes)}, ${otpChallenges.createdAt} + ${minutes(OTP_MAX_TTL_MINUTES)})`,
        })
        .where(eq(otpChallenges.id, id))
        .returning();
      return toChallenge(row!);
    },

    async claimTry(id) {
      const [row] = await db
        .update(otpChallenges)
        .set({ attempts: sql`${otpChallenges.attempts} + 1` })
        .where(
          and(
            eq(otpChallenges.id, id),
            sql`${otpChallenges.attempts} < ${otpChallenges.maxAttempts}`,
            isNull(otpChallenges.consumedAt),
          ),
        )
        .returning({ attempts: otpChallenges.attempts });
      return row?.attempts ?? null;
    },

    async lockChallenge(id, until) {
      await db.update(otpChallenges).set({ lockedUntil: until }).where(eq(otpChallenges.id, id));
    },

    async consume(id) {
      const rows = await db
        .update(otpChallenges)
        .set({
          consumedAt: sql`now()`,
          attempts: sql`greatest(${otpChallenges.attempts} - 1, 0)`,
        })
        .where(and(eq(otpChallenges.id, id), isNull(otpChallenges.consumedAt)))
        .returning({ id: otpChallenges.id });
      return rows.length === 1;
    },

    async recordLockout(lock) {
      await db.insert(accountLockouts).values({
        subjectKind: lock.subjectKind,
        subjectHash: bytes(lock.subjectHash),
        userId: lock.userId,
        reason: lock.reason,
        lockedUntil: lock.lockedUntil,
      });
    },
  };
};

/**
 * The remote-config values of the core, read on each call and validated: a missing, non-integer
 * or impossible value is 503 `dependency_unavailable`, never a guessed default. Only limits with a
 * source are applied (no bounds are seeded for these keys, GAP-MOD03-14): a minimum length above
 * the hashing bound would refuse every password, and a code cannot outlive the table's ten minutes.
 */
export const createCredentialConfig = (database: Database): CredentialConfig => {
  const { db } = database;
  // On the caller's transaction when one is open (P-1411, TRX-1186), else on the pool.
  const readInt = async (key: string, min: number, max: number, on: Pick<Tx, 'select'> = db) => {
    const [row] = await on
      .select({ value: remoteConfig.value })
      .from(remoteConfig)
      .where(eq(remoteConfig.key, key))
      .limit(1);
    const value = row?.value;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new ProblemError('dependency_unavailable');
    }
    return value;
  };
  return {
    passwordMinLength: () => readInt('auth.password_min_length', 1, MEMBER_PASSWORD_MAX_LENGTH),
    otpTtlMinutes: (tx) => readInt('otp.ttl_minutes', 1, OTP_MAX_TTL_MINUTES, tx),
    otpResendSeconds: () => readInt('otp.resend_seconds', 1, Number.MAX_SAFE_INTEGER),
    // P-1050 (TRX-826): the wait past the account-wide wrong-password count. A missing or bad
    // value reads as no wait: it must never stop a sign-in.
    wrongPasswordDelayMs: () => readInt('login.wrong_password_delay_ms', 0, 30_000).catch(() => 0),
  };
};
