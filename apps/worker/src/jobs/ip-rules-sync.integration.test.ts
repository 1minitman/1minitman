import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { fakeCloudflare, type FakeCloudflare } from '../edge/cloudflare-fake.test-support';
import { ownedNote } from '../edge/cloudflare';
import { placeholderIpAccessRules } from '../edge/placeholders';
import { jobFailedKey, postgresFailureNotifier } from '../platform/failure-notifier';
import { testAdminHolding, type TestAdmin } from '../platform/test-admins';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  createIpRulesSync,
  IP_RULES_SYNC_EXPIRE_SECONDS,
  IP_RULES_SYNC_JOB,
  notConfiguredNoticeId,
  syncIpRules,
} from './ip-rules-sync';

// ip_rules.sync as app_worker against a recording Cloudflare fake (MOD-17-WRK-01, P-1120; TRX-894;
// MOD-17 rules 2, 4 and 16; coordinator rulings of 27 Dec 2026). Every run is limited to this
// file's own rules (`onlyRules`), as the suites share one database in CI. The rules use networks of
// the IPv6 documentation range 2001:db8::/32 with a per-run third group, so no other suite's
// traffic falls inside them; they are deleted afterwards.

describe.skipIf(!databaseTestsReady)('ip_rules.sync', () => {
  let worker: Database;
  let admin: TestAdmin;
  const rules: string[] = [];
  const group = 0x1000 + Math.floor(Math.random() * 0xe000);
  let subnet = 0;
  /** A fresh network of this run's band, one per third group (a /48, or the given size). */
  const net = (length = 48) => {
    subnet += 1;
    const base = `2001:db8:${(group + subnet).toString(16)}`;
    return length === 128 ? `${base}::1/128` : `${base}::/${length}`;
  };
  const logger = recordingLogger();
  const noticeKeys: string[] = [];

  beforeAll(async () => {
    worker = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local' });
    admin = await testAdminHolding(worker.sql, ['jobs.read']);
  });
  afterAll(async () => {
    if (rules.length > 0) {
      await worker.sql`DELETE FROM ip_access_rules WHERE id = ANY(${rules}::uuid[])`;
    }
    if (noticeKeys.length > 0) {
      await worker.sql`DELETE FROM admin_notifications WHERE dedupe_key = ANY(${noticeKeys})`;
    }
    await admin.remove();
    await worker.close();
  });

  /** A rule as an approval writes it. */
  const rule = async ({
    list = 'deny',
    scope = 'all',
    cidr = net(),
    ageHours = 0,
  }: { list?: 'allow' | 'deny'; scope?: string; cidr?: string; ageHours?: number } = {}) => {
    const [row] = await worker.sql<{ id: string }[]>`
      INSERT INTO ip_access_rules (cidr, list, scope, reason, label, expires_at, created_at)
      VALUES (${cidr}::cidr, ${list}::list_kind_t, ${scope}, 'Synthetic range for the sync test',
              'p1120', now() + interval '7 days', now() - make_interval(hours => ${ageHours}::int))
      RETURNING id::text AS id`;
    rules.push(row!.id);
    return row!.id;
  };
  const rowOf = async (id: string) => {
    const [row] = await worker.sql<
      { cf_rule_id: string | null; synced: boolean; sync_error: string | null }[]
    >`SELECT cf_rule_id, synced_at IS NOT NULL AS synced, sync_error
        FROM ip_access_rules WHERE id = ${id}::uuid`;
    return { ...row! };
  };
  const sync = (
    edge: FakeCloudflare | ReturnType<typeof placeholderIpAccessRules>,
    only: string[],
    now?: () => Date,
  ) =>
    syncIpRules(worker, edge, logger, {
      onlyRules: only,
      notifier: postgresFailureNotifier(worker),
      ...(now ? { now } : {}),
    });
  /** The calls a run made beyond listing. */
  const changes = (fake: FakeCloudflare, from = 0) =>
    fake.calls.slice(from).filter((call) => call !== 'list');

  test('rule 2: an approved scope-all deny rule is pushed by the next run, tagged as ours; cf_rule_id and synced_at are recorded', async () => {
    const fake = fakeCloudflare();
    const cidr = net();
    const id = await rule({ cidr });
    const outcome = await sync(fake, [id]);
    expect(outcome).toMatchObject({ created: 1, failed: 0, stopped: null });
    const [edge] = fake.ownedFor(id);
    expect(edge).toMatchObject({
      mode: 'block',
      target: 'ip_range',
      value: cidr,
      note: ownedNote(id),
    });
    expect(await rowOf(id)).toEqual({ cf_rule_id: edge!.id, synced: true, sync_error: null });
    // Converged: a second run changes nothing at Cloudflare.
    const before = fake.calls.length;
    await sync(fake, [id]);
    expect(changes(fake, before)).toEqual([]);
    // A single address goes as `ip6`.
    const host = await rule({ cidr: net(128) });
    await sync(fake, [host]);
    expect(fake.ownedFor(host)[0]).toMatchObject({ target: 'ip6' });
  });

  test('rule 4: an expired and a removed rule are deleted at Cloudflare and cf_rule_id cleared; a rerun calls nothing', async () => {
    const fake = fakeCloudflare();
    const expired = await rule();
    const removed = await rule();
    await sync(fake, [expired, removed]);
    expect(fake.ownedFor(expired)).toHaveLength(1);
    expect(fake.ownedFor(removed)).toHaveLength(1);
    await worker.sql`UPDATE ip_access_rules SET expires_at = now() - interval '1 second'
                      WHERE id = ${expired}::uuid`;
    // As the API's removal writes it.
    await worker.sql`UPDATE ip_access_rules SET removed_at = now(), synced_at = NULL
                      WHERE id = ${removed}::uuid`;
    const outcome = await sync(fake, [expired, removed]);
    expect(outcome).toMatchObject({ deleted: 2, failed: 0 });
    expect([fake.ownedFor(expired), fake.ownedFor(removed)]).toEqual([[], []]);
    expect(await rowOf(expired)).toEqual({ cf_rule_id: null, synced: true, sync_error: null });
    expect(await rowOf(removed)).toEqual({ cf_rule_id: null, synced: true, sync_error: null });
    const before = fake.calls.length;
    await sync(fake, [expired, removed]);
    expect(fake.calls.slice(before)).toEqual(['list']);
  });

  test('rule 16: a sync changes only IP Access Rules it tagged; an untagged rule is never deleted', async () => {
    const fake = fakeCloudflare();
    const office = fake.addForeign({
      mode: 'whitelist',
      target: 'ip_range',
      value: '2001:db8:ffff::/48',
      note: 'office VPN, made by hand',
    });
    const live = await rule();
    const gone = await rule();
    await sync(fake, [live, gone]);
    await worker.sql`UPDATE ip_access_rules SET removed_at = now() WHERE id = ${gone}::uuid`;
    await sync(fake, [live, gone]);
    expect(fake.rules.get(office.id)).toEqual(office);
    // Every change named one of our rules or one of ours at the edge.
    const ours = new Set([live, gone].flatMap((id) => [`create:${id}`]));
    for (const call of changes(fake)) {
      if (call.startsWith('create:')) expect(ours.has(call)).toBe(true);
      else expect(call).not.toBe(`delete:${office.id}`);
    }
    expect(changes(fake).filter((c) => c.startsWith('delete:'))).toHaveLength(1);
  });

  test('ruling 3: an allow rule, even of scope all, is never pushed; a scoped deny rule stays API only', async () => {
    const fake = fakeCloudflare();
    const allow = await rule({ list: 'allow', scope: 'all' });
    const scoped = await rule({ scope: 'api' });
    const outcome = await sync(fake, [allow, scoped]);
    expect(outcome).toMatchObject({ created: 0, deleted: 0, failed: 0 });
    expect(changes(fake)).toEqual([]);
    expect(await rowOf(allow)).toEqual({ cf_rule_id: null, synced: false, sync_error: null });
    expect(await rowOf(scoped)).toEqual({ cf_rule_id: null, synced: false, sync_error: null });
  });

  test('a rule deleted at Cloudflare by hand is pushed again; a tagged rule with no row and a duplicate are deleted', async () => {
    const fake = fakeCloudflare();
    const id = await rule();
    await sync(fake, [id]);
    const [first] = fake.ownedFor(id);
    fake.handDelete(first!.id);
    await sync(fake, [id]);
    const [again] = fake.ownedFor(id);
    expect(again!.id).not.toBe(first!.id);
    expect((await rowOf(id)).cf_rule_id).toBe(again!.id);
    // A duplicate of our tag (a race) and a tagged rule whose row is gone.
    const extra = fake.addForeign({ ...again!, note: ownedNote(id) });
    const orphan = fake.addForeign({
      mode: 'block',
      target: 'ip_range',
      value: net(),
      note: ownedNote(crypto.randomUUID()),
    });
    await sync(fake, [id]);
    expect(fake.rules.has(extra.id)).toBe(false);
    expect(fake.rules.has(orphan.id)).toBe(false);
    expect(fake.rules.has(again!.id)).toBe(true);
  });

  test('a 429 or a 5xx sets sync_error and the run goes on; the next run clears it', async () => {
    const fake = fakeCloudflare();
    const limited = await rule();
    const broken = await rule();
    const fine = await rule();
    fake.failNext('rate_limited');
    fake.failNext('server');
    const outcome = await sync(fake, [limited, broken, fine]);
    expect(outcome).toMatchObject({ created: 1, failed: 2 });
    expect([(await rowOf(limited)).sync_error, (await rowOf(broken)).sync_error]).toEqual([
      'rate_limited',
      'server_error',
    ]);
    expect((await rowOf(fine)).cf_rule_id).not.toBeNull();
    await sync(fake, [limited, broken, fine]);
    for (const id of [limited, broken]) {
      expect(await rowOf(id)).toMatchObject({ synced: true, sync_error: null });
    }
    // A duplicate refusal (another run made it first) adopts Cloudflare's copy.
    const raced = await rule();
    fake.failNext('duplicate');
    expect(await sync(fake, [raced])).toMatchObject({ adopted: 1, failed: 0 });
    expect((await rowOf(raced)).cf_rule_id).toBe(fake.ownedFor(raced)[0]!.id);
  });

  test('a size Cloudflare does not take is recorded as unsupported_prefix and never sent', async () => {
    const fake = fakeCloudflare();
    const id = await rule({ cidr: net(56) });
    expect(await sync(fake, [id])).toMatchObject({ created: 0, failed: 1 });
    expect(changes(fake)).toEqual([]);
    expect((await rowOf(id)).sync_error).toBe('unsupported_prefix');
  });

  test('Cloudflare unreachable at the list: nothing is written and the run fails', async () => {
    const fake = fakeCloudflare();
    const id = await rule();
    fake.unreachable = true;
    await expect(sync(fake, [id])).rejects.toMatchObject({ kind: 'unreachable' });
    expect(await rowOf(id)).toEqual({ cf_rule_id: null, synced: false, sync_error: null });
  });

  test('ruling 2: the placeholder in production sets not_configured; one notice a UTC day; configured, the rule is pushed', async () => {
    const id = await rule();
    const placeholder = placeholderIpAccessRules('production');
    const day1 = new Date('2031-03-04T09:00:00Z');
    const day1Later = new Date('2031-03-04T23:30:00Z');
    const day2 = new Date('2031-03-05T00:10:00Z');
    noticeKeys.push(
      jobFailedKey(IP_RULES_SYNC_JOB, notConfiguredNoticeId(day1)),
      jobFailedKey(IP_RULES_SYNC_JOB, notConfiguredNoticeId(day2)),
    );
    expect(await sync(placeholder, [id], () => day1)).toMatchObject({
      stopped: 'not_configured',
      notConfigured: 1,
    });
    expect(await sync(placeholder, [id], () => day1Later)).toMatchObject({ notConfigured: 0 });
    expect((await rowOf(id)).sync_error).toBe('not_configured');
    expect(await admin.jobFailed(IP_RULES_SYNC_JOB, notConfiguredNoticeId(day1))).toBe(1);
    expect(await admin.jobFailed(IP_RULES_SYNC_JOB, notConfiguredNoticeId(day2))).toBe(0);
    await sync(placeholder, [id], () => day2);
    expect(await admin.jobFailed(IP_RULES_SYNC_JOB, notConfiguredNoticeId(day2))).toBe(1);
    expect(notConfiguredNoticeId(day1)).toBe('cloudflare_not_configured:2031-03-04');
    // Once Cloudflare answers, the rule is pushed and the error cleared.
    const fake = fakeCloudflare();
    await sync(fake, [id]);
    expect(await rowOf(id)).toMatchObject({ synced: true, sync_error: null });
  });

  test('a rule still not at Cloudflare after jobs.stuck_item_hours raises job.failed once, by its id', async () => {
    const fake = fakeCloudflare();
    const id = await rule({ ageHours: 48 });
    fake.failNext('server');
    await sync(fake, [id]);
    expect(await admin.jobFailed(IP_RULES_SYNC_JOB, id)).toBe(1);
    noticeKeys.push(jobFailedKey(IP_RULES_SYNC_JOB, id));
    fake.failNext('server');
    await sync(fake, [id]);
    expect(await admin.jobFailed(IP_RULES_SYNC_JOB, id)).toBe(1);
  });

  test('the job: ip_rules.sync, each attempt ended within 4 minutes, below its 5-minute cron', () => {
    const job = createIpRulesSync({ edge: () => fakeCloudflare() });
    expect([job.name, job.expireInSeconds]).toEqual([
      IP_RULES_SYNC_JOB,
      IP_RULES_SYNC_EXPIRE_SECONDS,
    ]);
    expect(IP_RULES_SYNC_EXPIRE_SECONDS).toBeLessThan(300);
  });
});
