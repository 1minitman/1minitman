import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { withRemoteConfigForTest } from '@1minitman/db/test-support';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import type { AdminEvents } from '../realtime/admin-events';
import { createSecurityDetect, runSecurityDetect } from './security-detect';

// security.detect on PostgreSQL as app_worker (MOD-17-WRK-02a, P-0846, TRX-620): the two sign-in
// rules, each with a fixture that fires it and one that does not (plan §8 row 10), rules 7 and 8,
// the bell rows for network.respond and the stream event. This run's attempts sit on a fixed day
// of 2025 of its own, from networks of 100.64.0.0/10 of its own; every row is removed afterwards.

const ready = databaseTestsReady && Boolean(migrationUrl);
const STUFFING = 'security.detect.credential_stuffing';
const SPRAYING = 'security.detect.password_spraying';

describe.skipIf(!ready)('security.detect (MOD-17-WRK-02a)', () => {
  let worker: Database;
  let owner: postgres.Sql;
  const run = 1 + Math.floor(Math.random() * 60);
  const day = Date.UTC(2025, 5, 1) + Math.floor(Math.random() * 200) * 86_400_000;
  const at = new Date(day + 12 * 3_600_000); // noon of that day
  const net = (third: number) => `100.${64 + run}.${third}`;
  const prefix = (third: number) => `${net(third)}.0/24`;
  const responder = crypto.randomUUID();
  const reader = crypto.randomUUID();
  let roleIds: string[] = [];

  /** `n` failed password sign-ins from `ip` for account `account`, at 10:00 of the day. */
  const fail = async (ip: string, account: string, n: number, reason = 'invalid_credentials') => {
    for (let i = 0; i < n; i += 1) {
      await owner`
        INSERT INTO login_attempts (identifier_hash, method, success, failure_reason, ip, created_at)
        VALUES (decode(md5(${account}) || md5(${account}), 'hex'), 'password', false, ${reason},
                ${ip}::inet, ${new Date(day + 10 * 3_600_000 + i * 1000).toISOString()}::timestamptz)`;
    }
  };
  const detections = async () => [
    ...(await owner<
      { rule_key: string; subject_value: string; window_start: Date; evidence: unknown }[]
    >`
      SELECT rule_key, subject_value, window_start, evidence FROM security_detections
       WHERE subject_value LIKE ${`100.${64 + run}.%`} ORDER BY rule_key, subject_value`),
  ];
  const bell = async (adminId: string) => [
    ...(await owner<{ type: string; title: string; link: string }[]>`
      SELECT type, title, link FROM admin_notifications WHERE admin_id = ${adminId}::uuid`),
  ];
  const events = () => {
    const sent: [string, string][] = [];
    const fake = {
      detectionRaised: (id: string, rule: string) => {
        sent.push([id, rule]);
        return Promise.resolve();
      },
    } as unknown as AdminEvents;
    return { fake, sent };
  };
  const detect = (stream: AdminEvents | null = null, logger = recordingLogger()) =>
    runSecurityDetect(worker, { events: stream, logger, now: at });

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
    owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
    const roles: [string, string][] = [
      ['respond', 'network.respond'],
      ['read', 'network.read'],
    ];
    for (const [admin, [name, permission]] of [responder, reader].map(
      (id, i) => [id, roles[i]!] as const,
    )) {
      await owner`
        INSERT INTO admin_users (id, email, full_name, display_name, status, password_hash)
        VALUES (${admin}, ${`wrk-detect-${admin}@example.test`}, 'Synthetic Responder', ${name},
                'active', 'synthetic-not-a-real-hash')`;
      const [role] = await owner<{ id: string }[]>`
        INSERT INTO admin_roles (key, name, description)
        VALUES (${`t_detect_${name}_${admin.replace(/[^a-f]/g, '').slice(0, 10)}`}, ${`Test ${name}`}, 'Detection test role')
        RETURNING id::text AS id`;
      roleIds = [...roleIds, role!.id];
      await owner`INSERT INTO admin_role_permissions (role_id, permission_key) VALUES (${role!.id}, ${permission})`;
      await owner`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind) VALUES (${admin}, ${role!.id}, 'global')`;
    }
  });

  afterAll(async () => {
    await owner`DELETE FROM security_detections WHERE subject_value LIKE ${`100.${64 + run}.%`}`;
    await owner`DELETE FROM login_attempts WHERE ip << ${`100.${64 + run}.0.0/16`}::inet`;
    await owner`DELETE FROM otp_challenges WHERE ip << ${`100.${64 + run}.0.0/16`}::inet`;
    await owner`DELETE FROM admin_login_attempts WHERE ip << ${`100.${64 + run}.0.0/16`}::inet`;
    await owner`DELETE FROM api_request_ip_rollups WHERE ip_prefix << ${`100.${64 + run}.0.0/16`}::inet`;
    await owner`DELETE FROM admin_notifications WHERE admin_id IN (${responder}::uuid, ${reader}::uuid)`;
    await owner`DELETE FROM admin_user_roles WHERE admin_id IN (${responder}::uuid, ${reader}::uuid)`;
    await owner`DELETE FROM admin_role_permissions WHERE role_id = ANY(${roleIds}::uuid[])`;
    await owner`DELETE FROM admin_roles WHERE id = ANY(${roleIds}::uuid[])`;
    await owner`DELETE FROM admin_users WHERE id IN (${responder}::uuid, ${reader}::uuid)`;
    await Promise.all([owner.end(), worker.close()]);
  });

  test('rule 8: a rule whose threshold is null (as seeded) or not of its shape is not evaluated; the value is never logged', async () => {
    await fail(`${net(1)}.5`, `a-${run}`, 3);
    await withRemoteConfigForTest(
      { [STUFFING]: null, [SPRAYING]: { window_minutes: 60, threshold: 1 } },
      async () => {
        const logger = recordingLogger();
        expect((await detect(null, logger)).rules).toEqual({
          credential_stuffing: { off: true },
          password_spraying: { off: true }, // no `accounts`: not its shape
          otp_abuse: { off: true },
          signup_farming: { off: true },
          scraping: { off: true },
          webhook_forgery: { off: true },
          error_spike: { off: true },
          admin_attack: { off: true },
        });
        expect(logger.lines).toContainEqual(
          expect.objectContaining({
            message: 'security.detect: value not of its shape, rule off',
            fields: { key: SPRAYING },
          }),
        );
      },
    );
    expect(await detections()).toEqual([]);
  });

  test('credential stuffing: a network at the threshold fires once per window, counts only; below it does not; a rerun adds nothing (rule 7)', async () => {
    // net(2): 4 failures on 3 accounts, at the threshold. net(3): 3, one short. net(4): 5, but
    // "locked", not a wrong credential.
    await fail(`${net(2)}.7`, `b1-${run}`, 2);
    await fail(`${net(2)}.8`, `b2-${run}`, 1);
    await fail(`${net(2)}.9`, `b3-${run}`, 1);
    await fail(`${net(3)}.7`, `c1-${run}`, 3);
    await fail(`${net(4)}.7`, `d1-${run}`, 5, 'locked');
    await withRemoteConfigForTest(
      { [STUFFING]: { window_minutes: 1440, threshold: 4 }, [SPRAYING]: null },
      async () => {
        const stream = events();
        const first = await detect(stream.fake);
        expect(first.rules.credential_stuffing).toEqual({ hits: 1, created: 1 });
        const found = (await detections()).filter((d) => d.rule_key === 'credential_stuffing');
        expect(found).toEqual([
          {
            rule_key: 'credential_stuffing',
            subject_value: prefix(2),
            window_start: new Date(day),
            evidence: { attempts: 4, accounts: 3 },
          },
        ]);
        expect(stream.sent.map(([, rule]) => rule)).toEqual(['credential_stuffing']);
        expect(await bell(responder)).toEqual([
          { type: 'security.alert', title: 'credential_stuffing', link: '/network/detections' },
        ]);
        expect(await bell(reader)).toEqual([]); // network.read alone cannot act on it
        const again = events();
        expect((await detect(again.fake)).rules.credential_stuffing).toEqual({
          hits: 1,
          created: 0,
        });
        expect(again.sent).toEqual([]);
        expect(await bell(responder)).toHaveLength(1);
      },
    );
  });

  test('password spraying: many accounts a few times each fires; many tries per account or too few accounts does not', async () => {
    for (let i = 0; i < 5; i += 1) await fail(`${net(5)}.${10 + i}`, `e${i}-${run}`, 1);
    for (let i = 0; i < 5; i += 1) await fail(`${net(6)}.${10 + i}`, `f${i}-${run}`, 3);
    for (let i = 0; i < 2; i += 1) await fail(`${net(7)}.${10 + i}`, `g${i}-${run}`, 1);
    await withRemoteConfigForTest(
      { [STUFFING]: null, [SPRAYING]: { window_minutes: 1440, threshold: 2, accounts: 4 } },
      async () => {
        expect((await detect()).rules.password_spraying).toEqual(
          expect.objectContaining({ created: 1 }),
        );
        const found = (await detections()).filter((d) => d.rule_key === 'password_spraying');
        expect(found.map((d) => [d.subject_value, d.evidence])).toEqual([
          [prefix(5), { accounts: 5, attempts: 5, most_per_account: 1 }],
        ]);
      },
    );
  });

  test('the job opens the admin stream for the run, logs the outcome per rule, and closes it', async () => {
    let closed = 0;
    const job = createSecurityDetect({
      events: () =>
        ({
          detectionRaised: () => Promise.resolve(),
          close: () => {
            closed += 1;
          },
        }) as unknown as AdminEvents,
      now: () => at,
    });
    await withRemoteConfigForTest({ [STUFFING]: null, [SPRAYING]: null }, async () => {
      const logger = recordingLogger();
      await job.handle({}, { database: worker, logger } as never);
      expect(logger.lines).toContainEqual(
        expect.objectContaining({
          message: 'security rules evaluated',
          fields: expect.objectContaining({
            credential_stuffing: { off: true },
            password_spraying: { off: true },
            error_spike: { off: true },
          }),
        }),
      );
    });
    expect(closed).toBe(1);
  });

  test('P-0847: the six other rules each fire for one network and not for another', async () => {
    const tenAm = new Date(day + 10 * 3_600_000).toISOString();
    // otp_abuse: 5 codes to net(9) fires at 5; 4 to net(10) does not.
    for (const [third, n] of [
      [9, 5],
      [10, 4],
    ] as const) {
      for (let i = 0; i < n; i += 1) {
        await owner`
          INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at,
                                      max_attempts, ip, created_at)
          VALUES ('phone_sign_in', 'sms', decode(md5(${`o${third}-${i}-${run}`}) || md5('x'), 'hex'),
                  'synthetic', ${tenAm}::timestamptz + interval '5 minutes', 3, ${`${net(third)}.${i + 1}`}::inet,
                  ${tenAm}::timestamptz)`;
      }
    }
    // Before the window (#836 review): 5 codes to net(21) a minute before the day starts do not
    // fire, nor do they count toward today's window.
    const before = new Date(day - 60_000).toISOString();
    for (let i = 0; i < 5; i += 1) {
      await owner`
        INSERT INTO otp_challenges (purpose, channel, destination_hash, code_hash, expires_at,
                                    max_attempts, ip, created_at)
        VALUES ('phone_sign_in', 'sms', decode(md5(${`o21-${i}-${run}`}) || md5('x'), 'hex'),
                'synthetic', ${before}::timestamptz + interval '5 minutes', 3,
                ${`${net(21)}.${i + 1}`}::inet, ${before}::timestamptz)`;
    }
    // admin_attack: 3 failures from net(11) fire at 3; 3 successes from net(12) do not.
    for (const [third, success] of [
      [11, false],
      [12, true],
    ] as const) {
      for (let i = 0; i < 3; i += 1) {
        await owner`
          INSERT INTO admin_login_attempts (email_hash, step, success, ip, created_at)
          VALUES (decode(md5(${`a${third}-${i}-${run}`}) || md5('x'), 'hex'), 'password', ${success},
                  ${`${net(third)}.9`}::inet, ${tenAm}::timestamptz)`;
      }
    }
    // The rollups rules: one bucket per network and route.
    const bucket = (
      third: number,
      route: string,
      requests: number,
      s4: number,
      s5: number,
    ) => owner`
      INSERT INTO api_request_ip_rollups (bucket_start, ip_prefix, route_key, requests, errors,
                                          status_4xx, status_5xx)
      VALUES (${tenAm}::timestamptz, ${prefix(third)}::cidr, ${route}, ${requests}, ${s5}, ${s4}, ${s5})`;
    await bucket(13, '/v1/auth/email/start', 6, 0, 0); // signup_farming fires at 6
    await bucket(14, '/v1/auth/email/start', 6, 6, 0); // all refused: no sign-ups
    await bucket(15, '/v1/discovery/deck', 4, 0, 0); // scraping: 4 + 3 reads fire at 7
    await bucket(15, '/v1/specs/:userId', 3, 0, 0);
    await bucket(16, '/v1/me', 50, 0, 0); // not a discovery read
    await bucket(17, '/webhooks/:vendor', 5, 5, 0); // webhook_forgery fires at 5 refused
    await bucket(18, '/webhooks/:vendor', 10, 0, 0); // accepted calls
    await bucket(19, '/v1/me', 4, 0, 4); // error_spike fires at 4
    await bucket(20, '/v1/me', 3, 0, 3);
    // Before the window (#836 review): 4 server errors to net(22) a minute before the day starts.
    await owner`
      INSERT INTO api_request_ip_rollups (bucket_start, ip_prefix, route_key, requests, errors,
                                          status_4xx, status_5xx)
      VALUES (${new Date(day - 60_000).toISOString()}::timestamptz, ${prefix(22)}::cidr, '/v1/me',
              4, 4, 0, 4)`;
    const one = (threshold: number) => ({ window_minutes: 1440, threshold });
    await withRemoteConfigForTest(
      {
        [STUFFING]: null,
        [SPRAYING]: null,
        'security.detect.otp_abuse': one(5),
        'security.detect.admin_attack': one(3),
        'security.detect.signup_farming': one(6),
        'security.detect.scraping': one(7),
        'security.detect.webhook_forgery': one(5),
        'security.detect.error_spike': one(4),
      },
      async () => {
        await detect();
      },
    );
    const found = (await detections()).filter((d) =>
      [
        'otp_abuse',
        'admin_attack',
        'signup_farming',
        'scraping',
        'webhook_forgery',
        'error_spike',
      ].includes(d.rule_key),
    );
    expect(found.map((d) => [d.rule_key, d.subject_value, d.evidence])).toEqual([
      ['admin_attack', prefix(11), { attempts: 3, accounts: 3 }],
      ['error_spike', prefix(19), { errors: 4, requests: 4 }],
      ['otp_abuse', prefix(9), { sends: 5, destinations: 5 }],
      ['scraping', prefix(15), { reads: 7 }],
      ['signup_farming', prefix(13), { signups: 6 }],
      ['webhook_forgery', prefix(17), { refused: 5 }],
    ]);
  });

  test('a stream that cannot publish is logged by its kind; the detection and its bell rows stand', async () => {
    await fail(`${net(8)}.7`, `h1-${run}`, 16);
    await withRemoteConfigForTest(
      { [STUFFING]: { window_minutes: 1440, threshold: 16 }, [SPRAYING]: null },
      async () => {
        const logger = recordingLogger();
        const broken = {
          detectionRaised: () => Promise.reject(new TypeError('redis down')),
        } as unknown as AdminEvents;
        expect((await detect(broken, logger)).rules.credential_stuffing).toEqual(
          expect.objectContaining({ created: 1 }),
        );
        expect(logger.lines).toContainEqual(
          expect.objectContaining({
            message: 'security.detect: alert not published, the bell row stands',
            fields: { rule: 'credential_stuffing', error: 'TypeError' },
          }),
        );
        expect((await detections()).map((d) => d.subject_value)).toContain(prefix(8));
      },
    );
  });
});
