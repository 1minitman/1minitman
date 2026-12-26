import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { createApp } from '../../app';
import { createLogger } from '../logger';
import { testAppDeps } from '../observability/test-support';
import { createIpRuleCheck, postgresIpRuleLoader } from './index';

// The IP rule check through the app, on PostgreSQL as the member login (MOD-17-API-02, P-0771;
// TRX-546; MOD-17 plan §4.2, §8 row 4, rule 4 and §9). Rules are written by the owner, in the
// 198.18.0.0/15 benchmark range with a per-run octet so no other suite's traffic matches, and
// removed afterwards. The cache window is 0 here, so each request reads the rules.

const memberUrl = process.env.DATABASE_URL;
const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const ready = Boolean(memberUrl && ownerUrl);

describe.skipIf(!ready)('the IP rule check on PostgreSQL (MOD-17-API-02)', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
  const octet = 1 + Math.floor(Math.random() * 250);
  const net = (host: number) => `198.18.${octet}.${host}`;
  const rules: string[] = [];

  const deny = async (
    cidr: string,
    scope: 'api' | 'webhooks' | 'all' | 'admin',
    expiresIn = "interval '1 day'",
  ) => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO ip_access_rules (cidr, list, scope, reason, label, expires_at)
      VALUES (${cidr}::cidr, 'deny', ${scope}, 'Synthetic abusive range', 'p0771 test',
              now() + ${owner.unsafe(expiresIn)})
      RETURNING id::text AS id`;
    rules.push(row!.id);
    return row!.id;
  };
  const call = (path: string, ip: string) =>
    app.request(path, { method: 'GET', headers: { 'cf-connecting-ip': ip } });
  /** The problem's registry code, or null when the request was not refused by the check. */
  const refusal = async (path: string, ip: string) => {
    const res = await call(path, ip);
    if (res.status !== 403) return null;
    return ((await res.json()) as { reason?: string }).reason ?? null;
  };

  beforeAll(() => {
    database = createDatabase({ url: memberUrl ?? '', surface: 'member', appEnv: 'local', max: 2 });
    app = createApp({
      ...testAppDeps(),
      ipRules: createIpRuleCheck({
        load: postgresIpRuleLoader(database),
        logger: createLogger('error'),
        cacheMs: 0,
      }),
    });
  });

  afterAll(async () => {
    if (rules.length > 0) {
      await owner`DELETE FROM ip_access_rules WHERE id = ANY (${`{${rules.join(',')}}`}::uuid[])`;
    }
    await owner.end();
    await database.close();
  });

  test('§8 row 4: a live api deny rule refuses /v1 and /public/v1 with 403 ip_blocked, not /webhooks; other addresses pass', async () => {
    await deny(`198.18.${octet}.0/28`, 'api');
    expect(await refusal('/v1/config', net(5))).toBe('ip_blocked');
    expect(await refusal('/public/v1/contact', net(5))).toBe('ip_blocked');
    expect(await refusal('/webhooks/fake', net(5))).toBeNull();
    expect(await refusal('/v1/config', net(200))).toBeNull();
    // Nothing about the rule is answered.
    const body = JSON.stringify(await (await call('/v1/config', net(5))).json());
    expect(body).not.toContain('Synthetic abusive range');
    expect(body).not.toContain('p0771');
    expect(body).not.toContain(`198.18.${octet}`);
  });

  test("a webhooks rule refuses /webhooks only; an all rule refuses both; an admin rule is MOD-01's, and the probes are never checked", async () => {
    await deny(`198.18.${octet}.32/28`, 'webhooks');
    expect(await refusal('/webhooks/fake', net(40))).toBe('ip_blocked');
    expect(await refusal('/v1/config', net(40))).toBeNull();
    await deny(`198.18.${octet}.64/28`, 'all');
    expect(await refusal('/webhooks/fake', net(70))).toBe('ip_blocked');
    expect(await refusal('/v1/config', net(70))).toBe('ip_blocked');
    expect(await refusal('/health', net(70))).toBeNull();
    expect(await refusal('/ready', net(70))).toBeNull();
    expect(await refusal('/health/worker', net(70))).toBeNull();
    expect(await refusal('/admin/v1/me', net(70))).not.toBe('ip_blocked');
    await deny(`198.18.${octet}.96/28`, 'admin');
    expect(await refusal('/v1/config', net(100))).toBeNull();
  });

  test('rule 4, no restart: an expired or removed rule stops refusing; a new one starts', async () => {
    const id = await deny(`198.18.${octet}.128/28`, 'api');
    expect(await refusal('/v1/config', net(130))).toBe('ip_blocked');
    await owner`UPDATE ip_access_rules SET expires_at = now() - interval '1 second' WHERE id = ${id}::uuid`;
    expect(await refusal('/v1/config', net(130))).toBeNull();
    const again = await deny(`198.18.${octet}.128/28`, 'api');
    expect(await refusal('/v1/config', net(130))).toBe('ip_blocked');
    await owner`UPDATE ip_access_rules SET removed_at = now() WHERE id = ${again}::uuid`;
    expect(await refusal('/v1/config', net(130))).toBeNull();
  });

  test('§9: an IPv6 rule, and a deny over an allow for the same address (deny wins)', async () => {
    const v6 = `2001:db8:${octet.toString(16)}::/48`;
    await deny(v6, 'api');
    expect(await refusal('/v1/config', `2001:db8:${octet.toString(16)}::7`)).toBe('ip_blocked');
    expect(await refusal('/v1/config', '2001:db8:ffff::7')).toBeNull();
    const [allow] = await owner<{ id: string }[]>`
      INSERT INTO ip_access_rules (cidr, list, scope, reason, label)
      VALUES (${`198.18.${octet}.160/28`}::cidr, 'allow', 'api', 'Synthetic partner', 'p0771 test')
      RETURNING id::text AS id`;
    rules.push(allow!.id);
    expect(await refusal('/v1/config', net(165))).toBeNull();
    await deny(`198.18.${octet}.160/28`, 'api');
    expect(await refusal('/v1/config', net(165))).toBe('ip_blocked');
  });
});
