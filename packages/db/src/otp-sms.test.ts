import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import {
  DEFAULT_FAILOVER_THRESHOLD,
  OTP_SMS_KEYS,
  otpFailoverState,
  otpSmsVendor,
  readOtpSmsSettings,
} from './otp-sms';
import { databaseReady } from './test-env';

// Proves migration 0025 and the OTP SMS failover read (MOD-02-WRK-01, GAP-MOD02-33, TRX-153) on a
// real database. Every test runs in a REPEATABLE READ transaction that is rolled back: it first
// removes the probes of the vendors it uses, and probes other suites commit later stay invisible.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('migration 0025 and the OTP SMS failover', () => {
  const sql = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => sql.end());

  const ROLLBACK = new Error('rollback');
  const rolledBack = async (run: (tx: postgres.TransactionSql) => Promise<void>) => {
    await sql
      .begin('isolation level repeatable read', async (tx) => {
        await tx`DELETE FROM vendor_health_checks WHERE vendor IN ('termii', 'whatsapp')`;
        await run(tx);
        throw ROLLBACK;
      })
      .catch((error: unknown) => {
        if (error !== ROLLBACK) throw error;
      });
  };
  /** Writes probes oldest first; `true` is a good probe. Returns their ids in the same order. */
  const probes = async (tx: postgres.TransactionSql, vendor: string, outcomes: boolean[]) => {
    const ids: number[] = [];
    for (const [index, ok] of outcomes.entries()) {
      const [row] = await tx<{ id: string }[]>`
        INSERT INTO vendor_health_checks (vendor, checked_at, ok, latency_ms, detail)
        VALUES (${vendor}, now() - make_interval(secs => ${outcomes.length - index}), ${ok}, 10,
                ${ok ? 'http_200' : 'http_503'})
        RETURNING id::text AS id`;
      ids.push(Number(row!.id));
    }
    return ids;
  };
  const setKey = (tx: postgres.TransactionSql, key: string, value: unknown) =>
    tx`UPDATE remote_config SET value = (${JSON.stringify(value)}::text)::jsonb WHERE key = ${key}`;

  test('0025 seeds the three keys and the two schedules', async () => {
    const keys = await sql<
      { key: string; value: unknown; value_type: string; is_public: boolean }[]
    >`
      SELECT key, value, value_type, is_public FROM remote_config
       WHERE key IN (${OTP_SMS_KEYS.threshold}, ${OTP_SMS_KEYS.primary}, ${OTP_SMS_KEYS.fallback})
       ORDER BY key`;
    expect(keys.map((row) => ({ ...row }))).toEqual([
      { key: 'vendor.otp_failover_threshold', value: 3, value_type: 'int', is_public: false },
      { key: 'vendor.otp_sms_fallback', value: 'twilio', value_type: 'string', is_public: false },
      { key: 'vendor.otp_sms_primary', value: 'termii', value_type: 'string', is_public: false },
    ]);
    const jobs = await sql<{ name: string; cron: string; schedule: string; description: string }[]>`
      SELECT name, cron, schedule, description FROM worker_jobs
       WHERE name IN ('vendor.health', 'i18n.publish') ORDER BY name`;
    expect(jobs.map((row) => ({ ...row }))).toEqual([
      {
        name: 'i18n.publish',
        cron: '*/15 * * * *',
        schedule: 'on publish',
        description:
          'Check that the newest published snapshot of each locale is present and matches its recorded SHA-256',
      },
      {
        name: 'vendor.health',
        cron: '* * * * *',
        schedule: 'every minute',
        description: 'Probe vendors; OTP failover',
      },
    ]);
  });

  test('the seeded settings: termii first, twilio as fallback, three probes', async () => {
    await rolledBack(async (tx) => {
      expect(await readOtpSmsSettings(tx)).toEqual({
        primary: 'termii',
        fallback: 'twilio',
        threshold: 3,
      });
    });
  });

  test('with no probes, or fewer failures in a row than the threshold, the primary sends', async () => {
    await rolledBack(async (tx) => {
      expect(await otpSmsVendor(tx)).toBe('termii');
      await probes(tx, 'termii', [true, false, false]);
      expect(await otpFailoverState(tx)).toMatchObject({ failing: false, active: 'termii' });
    });
  });

  test('threshold failures in a row move codes to the fallback; the streak start is named', async () => {
    await rolledBack(async (tx) => {
      const ids = await probes(tx, 'termii', [true, false, false, false]);
      expect(await otpFailoverState(tx)).toEqual({
        primary: 'termii',
        fallback: 'twilio',
        threshold: 3,
        failing: true,
        streakStartId: ids[1]!,
        active: 'twilio',
      });
      // A longer streak keeps the same start, so a notification keyed on it is sent once.
      await probes(tx, 'termii', [false]);
      expect((await otpFailoverState(tx)).streakStartId).toBe(ids[1]!);
    });
  });

  test('hysteresis: good probes switch back only after threshold of them in a row', async () => {
    await rolledBack(async (tx) => {
      await probes(tx, 'termii', [false, false, false, true, true]);
      expect(await otpSmsVendor(tx)).toBe('twilio');
      await probes(tx, 'termii', [true]);
      expect(await otpFailoverState(tx)).toMatchObject({
        failing: false,
        streakStartId: null,
        active: 'termii',
      });
    });
  });

  test('probes older than a day do not count', async () => {
    await rolledBack(async (tx) => {
      await probes(tx, 'termii', [false, false, false]);
      await tx`UPDATE vendor_health_checks SET checked_at = checked_at - interval '1 day 1 minute'
                WHERE vendor = 'termii'`;
      expect(await otpSmsVendor(tx)).toBe('termii');
    });
  });

  test('vendor-neutral: another primary, fallback and threshold come from the keys', async () => {
    await rolledBack(async (tx) => {
      await setKey(tx, OTP_SMS_KEYS.primary, 'whatsapp');
      await setKey(tx, OTP_SMS_KEYS.fallback, 'resend');
      await setKey(tx, OTP_SMS_KEYS.threshold, 2);
      await probes(tx, 'termii', [false, false, false]);
      expect(await otpSmsVendor(tx)).toBe('whatsapp');
      await probes(tx, 'whatsapp', [false, false]);
      expect(await otpFailoverState(tx)).toMatchObject({
        primary: 'whatsapp',
        threshold: 2,
        failing: true,
        active: 'resend',
      });
    });
  });

  test('keys not set: no primary sends nothing; no fallback keeps the primary; default threshold', async () => {
    await rolledBack(async (tx) => {
      await setKey(tx, OTP_SMS_KEYS.threshold, null);
      await setKey(tx, OTP_SMS_KEYS.fallback, null);
      await probes(tx, 'termii', [false, false, false]);
      expect(await otpFailoverState(tx)).toMatchObject({
        threshold: DEFAULT_FAILOVER_THRESHOLD,
        failing: true,
        active: 'termii',
      });
      await setKey(tx, OTP_SMS_KEYS.primary, null);
      expect(await otpFailoverState(tx)).toMatchObject({
        primary: null,
        failing: false,
        active: null,
      });
    });
  });
});
