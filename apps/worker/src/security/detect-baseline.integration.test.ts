import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { detectBaseline, formatBaseline, MAX_WINDOWS } from './detect-baseline';

// The staging attack baseline on PostgreSQL as app_worker (P-1268, TRX-1042): each rule's own
// query over aligned windows, counts only. This run's rows sit on a day of 2024 of its own, from
// networks of 100.64.0.0/10 of its own; the period read is that day; every row is removed after.

const ready = databaseTestsReady && Boolean(migrationUrl);

describe.skipIf(!ready)('detect baseline (P-1268)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = 1 + Math.floor(Math.random() * 60);
  const day = Date.UTC(2024, 0, 1) + Math.floor(Math.random() * 300) * 86_400_000;
  const from = new Date(day);
  const to = new Date(day + 86_400_000);
  const net = (third: number) => `100.${64 + run}.${third}`;
  const at = (hour: number, second = 0) => new Date(day + hour * 3_600_000 + second * 1000);

  /** A failed password sign-in from `ip` for `account` at `when`. */
  const fail = (ip: string, account: string, when: Date) => owner`
    INSERT INTO login_attempts (identifier_hash, method, success, failure_reason, ip, created_at)
    VALUES (decode(md5(${account}) || md5(${account}), 'hex'), 'password', false,
            'invalid_credentials', ${ip}::inet, ${when.toISOString()}::timestamptz)`;

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    // 10:00–10:15: net(1) 3 tries on one account; net(2) 7 tries on 7 accounts.
    for (let i = 0; i < 3; i += 1) await fail(`${net(1)}.5`, `one-${run}`, at(10, i));
    for (let i = 0; i < 7; i += 1) await fail(`${net(2)}.9`, `many-${run}-${i}`, at(10, i));
    // 11:00–11:15: net(1) 2 tries on one account.
    for (let i = 0; i < 2; i += 1) await fail(`${net(1)}.6`, `one-${run}`, at(11, i));
    // 10:00: 40 deck reads from net(3).
    await owner`
      INSERT INTO api_request_ip_rollups (bucket_start, ip_prefix, route_key, requests, errors,
                                          status_4xx, status_5xx)
      VALUES (${at(10).toISOString()}::timestamptz, ${`${net(3)}.0/24`}::cidr, '/v1/discovery/deck',
              40, 0, 0, 0)`;
  });

  afterAll(async () => {
    await owner`DELETE FROM login_attempts WHERE ip << ${`100.${64 + run}.0.0/16`}::inet`;
    await owner`DELETE FROM api_request_ip_rollups WHERE ip_prefix << ${`100.${64 + run}.0.0/16`}::inet`;
    await Promise.all([owner.end(), worker.close()]);
  });

  const off = Object.fromEntries(
    [
      'credential_stuffing',
      'password_spraying',
      'otp_abuse',
      'signup_farming',
      'scraping',
      'webhook_forgery',
      'error_spike',
      'admin_attack',
    ].map((rule) => [`security.detect.${rule}`, null]),
  );

  test('per rule: the counts per window and network, their spread, the firings and a suggestion', async () => {
    const results = await withRemoteConfigForTest(off, () => detectBaseline(worker, { from, to }));
    const byRule = Object.fromEntries(results.map((r) => [r.rule, r]));
    expect(results.map((r) => r.rule)).toEqual([
      'credential_stuffing',
      'password_spraying',
      'otp_abuse',
      'signup_farming',
      'scraping',
      'webhook_forgery',
      'error_spike',
      'admin_attack',
    ]);
    expect(byRule.credential_stuffing).toMatchObject({
      metric: 'attempts',
      window_minutes: 15,
      window_from: 'default',
      windows: 96,
      active_windows: 2,
      samples: 3,
      p50: 3,
      max: 7,
      suggested_threshold: 20,
    });
    expect(byRule.credential_stuffing!.would_fire[0]).toEqual({
      threshold: 5,
      pairs: 1,
      windows: 1,
    });
    expect(byRule.password_spraying).toMatchObject({
      metric: 'accounts',
      samples: 3,
      max: 7,
      most_per_account_max: 3,
    });
    expect(byRule.scraping).toMatchObject({ samples: 1, max: 40, suggested_threshold: 100 });
    for (const rule of ['otp_abuse', 'signup_farming', 'webhook_forgery', 'error_spike']) {
      expect(byRule[rule]).toMatchObject({ samples: 0, max: 0, suggested_threshold: null });
    }
  });

  test('a configured window is used; --window overrides it; a day-long window sums the day', async () => {
    const configured = await withRemoteConfigForTest(
      { ...off, 'security.detect.credential_stuffing': { window_minutes: 60, threshold: 10 } },
      () => detectBaseline(worker, { from, to, rules: ['credential_stuffing'] }),
    );
    expect(configured).toHaveLength(1);
    expect(configured[0]).toMatchObject({
      window_minutes: 60,
      window_from: 'configured',
      windows: 24,
    });
    const day = await withRemoteConfigForTest(off, () =>
      detectBaseline(worker, { from, to, windowMinutes: 1440, rules: ['credential_stuffing'] }),
    );
    // One window: net(1) 5 tries in all, net(2) 7.
    expect(day[0]).toMatchObject({ window_from: 'given', windows: 1, samples: 2, max: 7, p50: 5 });
  });

  test('the report names no network: counts only', async () => {
    const results = await withRemoteConfigForTest(off, () => detectBaseline(worker, { from, to }));
    const text = formatBaseline(results, from, to) + JSON.stringify(results);
    expect(text).not.toContain(`100.${64 + run}.`);
    expect(text).toContain('credential_stuffing');
  });

  test('too many windows, or an empty period, is refused before anything is read', async () => {
    const long = new Date(day + 60 * 86_400_000);
    await expect(
      detectBaseline(worker, { from, to: long, windowMinutes: 1, rules: ['scraping'] }),
    ).rejects.toThrow(`more than ${MAX_WINDOWS}`);
    await expect(detectBaseline(worker, { from: to, to: from })).rejects.toThrow(
      'the period is empty',
    );
  });
});
