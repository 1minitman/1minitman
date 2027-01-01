import type { Database } from '@1minitman/db';
import type { FieldCipher } from '@1minitman/storage';
import { renderCopy } from '@1minitman/messaging';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { flooredTimeout } from '../../../platform/redis-timeouts';
import type { LiveNumber } from '../../../platform/settings';
import { withAuditedAdminTx, type AuditContext } from '../../admin-access';

// P-1423 (TRX-1198; GAP-MOD11-02; coordinator, 1 Jan 2027): an admin's own push and SMS test
// destinations ([ADM A25] "the admin's own registered test device"), in `admin_test_destinations`
// (migration 0033). Only the session's admin is ever read or written. A destination is sealed with
// the field cipher for its row (the column and `<admin>:<channel>`), as other sealed addresses are;
// reads answer it masked, and only a send opens it.
//
// An SMS number is kept only once a one-time code sent to it is confirmed: a compromised staff
// account could otherwise send texts from our sender ID to anyone. The pending number and the
// code's hash (MOD-03's Argon2id hasher, as member codes) live in Redis for the code's life, behind
// the phone step's guard (P-1298): a store that cannot answer is 503 with Retry-After, never a
// code sent without it.

export const TEST_DESTINATION_COLUMN = 'admin_test_destinations.destination_enc';
export type TestChannel = 'push' | 'sms';

/** The life of a code sent to a new SMS test number, and the wrong codes that end it. */
export const TEST_SMS_CODE_SECONDS = 600;
export const TEST_SMS_CODE_ATTEMPTS = 5;

const utf8 = (value: string) => new TextEncoder().encode(value);
const text = (value: Uint8Array) => new TextDecoder().decode(value);
const rowOf = (adminId: string, channel: TestChannel) => `${adminId}:${channel}`;

/**
 * `+••••••••••678`: the last three digits only, or the last two for a number of nine characters
 * or fewer, so a short number is never shown near whole (the mask is audited in plain).
 */
export const maskNumber = (e164: string) => {
  const shown = e164.length >= 10 ? 3 : 2;
  return e164.length <= 4 ? '•••' : `+${'•'.repeat(e164.length - 1 - shown)}${e164.slice(-shown)}`;
};
/** `ExponentPushToken[…5f2a]`: the token's form and its last four characters. */
export const maskToken = (token: string) => {
  const open = token.indexOf('[');
  const inner = token.slice(open + 1, -1);
  return `${token.slice(0, open + 1)}…${inner.slice(-4)}]`;
};
const maskOf = (channel: TestChannel, value: string) =>
  channel === 'sms' ? maskNumber(value) : maskToken(value);

export interface TestDestinationsView {
  push: string | null;
  sms: string | null;
  sms_pending: string | null;
}

/** The part of Bun's `RedisClient` the pending code needs. */
export interface TestCodeRedis {
  set(key: string, value: string, mode: 'EX', seconds: number): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
}

export const TEST_CODE_TIMEOUT_MS = 500;
export const TEST_CODE_RETRY_AFTER_SECONDS = 2;
export const testSmsCodeKey = (adminId: string) => `admin:test-sms:${adminId}`;
/** The tries on the pending code, counted apart by INCR so parallel checks cannot share one. */
export const testSmsTriesKey = (adminId: string) => `admin:test-sms-tries:${adminId}`;

/** A pending SMS number: the number, the code's hash and the deadline. */
export interface PendingTestSms {
  e164: string;
  codeHash: string;
  expiresAt: string;
}

/** The phone step's guard (P-1298): a timeout or a Redis error is 503 with Retry-After. */
const guarded = async <T>(work: Promise<T>, timeoutMs: LiveNumber): Promise<T> => {
  const ms = flooredTimeout(timeoutMs, TEST_CODE_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('test code store timed out')), ms);
      }),
    ]);
  } catch {
    throw new ProblemError('dependency_unavailable', {
      retry_after_seconds: TEST_CODE_RETRY_AFTER_SECONDS,
    });
  } finally {
    clearTimeout(timer);
  }
};

const parsePending = (raw: string | null): PendingTestSms | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<PendingTestSms>;
    return typeof value.e164 === 'string' &&
      typeof value.codeHash === 'string' &&
      typeof value.expiresAt === 'string'
      ? (value as PendingTestSms)
      : null;
  } catch {
    return null;
  }
};

export interface PendingTestCodes {
  /** Keeps a new pending code and clears the tries of any earlier one. */
  put(adminId: string, pending: PendingTestSms): Promise<void>;
  get(adminId: string): Promise<PendingTestSms | null>;
  /**
   * Claims one try on the pending code before it is checked: an atomic INCR, so each parallel
   * check holds its own number and no more than the cap are ever checked. The count lives as long
   * as the code.
   */
  claimTry(adminId: string, pending: PendingTestSms): Promise<number>;
  drop(adminId: string): Promise<void>;
}

export const redisPendingTestCodes = (
  redis: TestCodeRedis,
  timeoutMs: LiveNumber = TEST_CODE_TIMEOUT_MS,
): PendingTestCodes => {
  const secondsLeft = (pending: PendingTestSms) =>
    Math.max(1, Math.ceil((new Date(pending.expiresAt).getTime() - Date.now()) / 1000));
  return {
    put: async (adminId, pending) => {
      await guarded(redis.del(testSmsTriesKey(adminId)), timeoutMs);
      await guarded(
        redis.set(testSmsCodeKey(adminId), JSON.stringify(pending), 'EX', secondsLeft(pending)),
        timeoutMs,
      );
    },
    get: async (adminId) =>
      parsePending(await guarded(redis.get(testSmsCodeKey(adminId)), timeoutMs)),
    claimTry: async (adminId, pending) => {
      const tries = await guarded(redis.incr(testSmsTriesKey(adminId)), timeoutMs);
      // Every claim sets the life again, so a count never outlives its code.
      await guarded(redis.expire(testSmsTriesKey(adminId), secondsLeft(pending)), timeoutMs);
      return tries;
    },
    drop: async (adminId) => {
      await guarded(redis.del(testSmsCodeKey(adminId)), timeoutMs);
      await guarded(redis.del(testSmsTriesKey(adminId)), timeoutMs);
    },
  };
};

export interface TestDestinationStore {
  /** The admin's destinations, masked. */
  view(adminId: string, pending: PendingTestSms | null): Promise<TestDestinationsView>;
  /** One destination in clear, for a send; null when the admin has none. */
  open(adminId: string, channel: TestChannel): Promise<string | null>;
  /** Keeps a destination (sealed), audited as `admin.test_destination.set`, masked. */
  set(context: AuditContext, adminId: string, channel: TestChannel, value: string): Promise<void>;
  /** Removes one, audited as `admin.test_destination.remove`; false when there was none. */
  remove(context: AuditContext, adminId: string, channel: TestChannel): Promise<boolean>;
  /** Records a code sent to a new number (`admin.test_destination.code_sent`, masked). */
  codeSent(context: AuditContext, adminId: string, e164: string): Promise<void>;
  /** Records a code the vendor refused to send (`admin.test_destination.code_send_failed`). */
  codeSendFailed(context: AuditContext, adminId: string, e164: string): Promise<void>;
}

export const createTestDestinationStore = (deps: {
  database: Database;
  cipher: FieldCipher;
}): TestDestinationStore => {
  const sealed = async (adminId: string) =>
    (await deps.database.db.execute(sql`
      SELECT channel::text AS channel, destination_enc FROM admin_test_destinations
       WHERE admin_id = ${adminId}::uuid`)) as unknown as {
      channel: TestChannel;
      destination_enc: Uint8Array;
    }[];
  const opened = async (adminId: string, channel: TestChannel, value: Uint8Array) =>
    text(await deps.cipher.decrypt(TEST_DESTINATION_COLUMN, rowOf(adminId, channel), value));
  const audited = (
    context: AuditContext,
    adminId: string,
    action: string,
    after: Record<string, string>,
  ): Promise<void> =>
    withAuditedAdminTx(deps.database, context, async (_tx, audit) => {
      await audit({
        action,
        targetType: 'admin_test_destinations',
        targetId: adminId,
        before: null,
        after,
        plain: Object.keys(after),
      });
    });

  return {
    async view(adminId, pending) {
      const view: TestDestinationsView = {
        push: null,
        sms: null,
        sms_pending: pending ? maskNumber(pending.e164) : null,
      };
      for (const row of await sealed(adminId)) {
        view[row.channel] = maskOf(
          row.channel,
          await opened(adminId, row.channel, row.destination_enc),
        );
      }
      return view;
    },
    async open(adminId, channel) {
      const row = (await sealed(adminId)).find((found) => found.channel === channel);
      return row ? opened(adminId, channel, row.destination_enc) : null;
    },
    async set(context, adminId, channel, value) {
      const enc = await deps.cipher.encrypt(
        TEST_DESTINATION_COLUMN,
        rowOf(adminId, channel),
        utf8(value),
      );
      await withAuditedAdminTx(deps.database, context, async (tx, audit) => {
        await tx.execute(sql`
          INSERT INTO admin_test_destinations (admin_id, channel, destination_enc)
          VALUES (${adminId}::uuid, ${channel}::notif_channel_t, ${Buffer.from(enc)})
          ON CONFLICT (admin_id, channel)
            DO UPDATE SET destination_enc = EXCLUDED.destination_enc, created_at = now()`);
        await audit({
          action: 'admin.test_destination.set',
          targetType: 'admin_test_destinations',
          targetId: adminId,
          before: null,
          after: { channel, destination: maskOf(channel, value) },
          plain: ['channel', 'destination'],
        });
      });
    },
    async remove(context, adminId, channel) {
      // Nothing to remove writes nothing: an audited transaction must audit what it changed.
      if (!(await sealed(adminId)).some((row) => row.channel === channel)) return false;
      return withAuditedAdminTx(deps.database, context, async (tx, audit) => {
        await tx.execute(sql`
          DELETE FROM admin_test_destinations
           WHERE admin_id = ${adminId}::uuid AND channel = ${channel}::notif_channel_t`);
        await audit({
          action: 'admin.test_destination.remove',
          targetType: 'admin_test_destinations',
          targetId: adminId,
          before: null,
          after: { channel },
          plain: ['channel'],
        });
        return true;
      });
    },
    codeSent: (context, adminId, e164) =>
      audited(context, adminId, 'admin.test_destination.code_sent', {
        channel: 'sms',
        destination: maskNumber(e164),
      }),
    codeSendFailed: (context, adminId, e164) =>
      audited(context, adminId, 'admin.test_destination.code_send_failed', {
        channel: 'sms',
        destination: maskNumber(e164),
      }),
  };
};

/** The key of the code SMS's words (migration 0379; a PLACEHOLDER under GAP-MOD02-10). */
export const ADMIN_TEST_CODE_KEY = 'notifications.admin_test_code.body';

/**
 * The code SMS's words, filled with `{code}` as delivery fills copy: the published `en` string
 * (staff copy is English; edited in A24), or null while it is not published (nothing is sent).
 */
export const adminTestCodeText =
  (database: Database) =>
  async (code: string): Promise<string | null> => {
    const [row] = (await database.db.execute(sql`
      SELECT value, is_icu FROM i18n_strings
       WHERE key = ${ADMIN_TEST_CODE_KEY} AND locale = 'en' AND status = 'published'`)) as unknown as {
      value: string;
      is_icu: boolean;
    }[];
    if (!row) return null;
    const rendered = renderCopy({ value: row.value, isIcu: row.is_icu, locale: 'en' }, { code });
    return rendered.ok ? rendered.text : null;
  };
