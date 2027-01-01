import { expect, test } from 'bun:test';
import { compareCatalogue } from '../platform/catalogue';
import { recordingLogger } from '../platform/test-support';
import { jobs, pendingJobs, retentionParts } from './index';

const NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/; // the worker_jobs.name CHECK, digits allowed by 0015

test('job names are unique and follow area.action', () => {
  const names = jobs.map((job) => job.name);
  expect(new Set(names).size).toBe(names.length);
  for (const name of names) expect(name).toMatch(NAME);
});

test('the pending manifest names an owner module for every entry', () => {
  for (const job of pendingJobs) {
    expect(job.name).toMatch(NAME);
    expect(job.owner).toMatch(/^MOD-[0-9]{2}$/);
    if (job.task)
      expect(job.task).toMatch(/^(MOD-[0-9]{2}-[A-Z]{3}-[0-9]{2}|GAP-[A-Z0-9]+-[0-9]{2})/);
  }
});

test('no job is both handled and pending, and none is listed twice', () => {
  const names = [...jobs.map((job) => job.name), ...pendingJobs.map((job) => job.name)];
  const report = compareCatalogue(
    jobs.map((job) => job.name),
    pendingJobs,
    names,
  );
  expect(report.handledAndPending).toEqual([]);
  expect(report.duplicates).toEqual([]);
  // 66 baseline rows + 4 from migration 0007 (TRX-049) + 1 from 0015 (TRX-127) +
  // admin.break_glass.expire from 0016 (TRX-123) + 2 from 0018 (TRX-131) +
  // admin.grants.expire_audit from 0047 (TRX-198) + face_template.delete from 0060 (TRX-225) +
  // liveness.template from 0061 (TRX-226) + blocks.finalize from 0106 (TRX-286) + invoices.render
  // from 0113 (TRX-293) + media.evidence_purge from 0114 (TRX-294) + billing.disputes_sync from
  // 0125 (TRX-308) + web_uploads.scan from 0138 (TRX-322; 0164, TRX-352, finds it there) +
  // cms.media.process and site.rebuild from 0152 (TRX-058) + contact.route_submissions from 0198
  // (TRX-424) + reports.urgent_notify from 0202 (TRX-432) + abuse.auto_restrict from 0214
  // (TRX-460) + privacy_evidence.process from 0222 (TRX-536) + webhooks.scrub from 0305
  // (TRX-813) + evidence.freeze from 0316 (TRX-839) + safety.escalations_unacked from 0320
  // (TRX-862) + slo.evaluate and ops.checks from 0328 (TRX-865) + billing.period_end from 0350
  // (TRX-1059) + billing.renewal_watch from 0351 (TRX-1066) + faces.reconcile from 0368
  // (TRX-1143); the database test checks the rows.
  expect(names).toHaveLength(96);
});

test('retention.purge runs media, unsubscribe tokens, report and appeal evidence, then the time-based parts (P-0652, P-0655, P-0736, P-0765, P-1289, P-1324)', () => {
  expect(retentionParts.map((part) => [part.name, part.owner])).toEqual([
    ['media', 'MOD-04'],
    ['notifications.unsubscribe_tokens', 'MOD-11'],
    ['waitlist.unsubscribe_tokens', 'MOD-15'],
    ['report-evidence', 'MOD-09'],
    ['appeal-evidence', 'MOD-09'],
    // P-1053 (TRX-829): the age-check ID, 12 months after the decision (DB-06).
    ['age-check-ids', 'MOD-09'],
    ['auth.records', 'MOD-03'],
    ['notifications.history', 'MOD-11'],
    ['support.closed', 'MOD-14'],
    ['meetups.shares', 'MOD-13'],
    // P-1289 (TRX-1063; GAP-MOD02-38): vendor probe results, 30 days after the probe.
    ['vendor_health.checks', 'MOD-02'],
    // P-1324 (TRX-1098; GAP-MOD17-14): security incidents, 7 years after resolution.
    ['security.incidents', 'MOD-17'],
    ['privacy-evidence', 'MOD-16'],
    ['groups.deleted', 'MOD-12'],
    ['group_invites.old', 'MOD-12'],
    // P-1070 (TRX-846): archived CMS media, and a withdrawn story's photos within a day.
    ['cms-media', 'MOD-15'],
  ]);
  expect(jobs.filter((job) => job.name === 'retention.purge')).toHaveLength(1);
});

// P-0708 (review of #677): the registered erasure.run reads APP_ENV when it runs and fails closed:
// unset or empty is refused like production, before it touches the database.
test('the registered erasure.run refuses to run when APP_ENV is unset or empty', async () => {
  const job = jobs.find((j) => j.name === 'erasure.run');
  expect(job).toBeDefined();
  const saved = process.env.APP_ENV;
  const context = {
    database: {} as never,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  } as unknown as Parameters<NonNullable<typeof job>['handle']>[1];
  try {
    delete process.env.APP_ENV;
    await expect(job!.handle({}, context)).rejects.toThrow('erasure.run refuses to run');
    process.env.APP_ENV = '';
    await expect(job!.handle({}, context)).rejects.toThrow('erasure.run refuses to run');
  } finally {
    if (saved === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = saved;
  }
});

// P-1120 (MOD-17-WRK-01): `ip_rules.sync` is registered and builds its Cloudflare port from the
// process when each run starts. With APP_ENV=production the port is the PLACEHOLDER, so the
// registered job marks the due rules `not_configured` and raises the day's notice; nothing else.
test('ip_rules.sync is registered, not pending, and reads its Cloudflare port from the process at each run', async () => {
  const job = jobs.find((j) => j.name === 'ip_rules.sync');
  expect(job?.expireInSeconds).toBe(240);
  expect(pendingJobs.map((p) => p.name)).not.toContain('ip_rules.sync');
  // P-1121: edge.import is registered too (its own test below).
  expect(pendingJobs.map((p) => p.name)).not.toContain('edge.import');
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?');
    if (/^\s*(UPDATE|INSERT)/.test(text)) {
      statements.push(
        `${text.replace(/\s+/g, ' ').trim().slice(0, 60)} | ${values.filter((v) => typeof v === 'string').join(',')}`,
      );
    }
    return Promise.resolve(Object.assign([], { count: 2 }));
  };
  const before = process.env.APP_ENV;
  process.env.APP_ENV = 'production';
  try {
    await job!.handle({}, { database: { sql } as never, logger: recordingLogger() });
  } finally {
    if (before === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = before;
  }
  expect(statements).toHaveLength(2);
  expect(statements[0]).toContain("UPDATE ip_access_rules SET sync_error = 'not_configured'");
  expect(statements[1]).toContain('INSERT INTO admin_notifications');
  expect(statements[1]).toMatch(
    /job\.failed:ip_rules\.sync:cloudflare_not_configured:\d{4}-\d{2}-\d{2}/,
  );
});

// P-1121 (MOD-17-WRK-01): `edge.import` is registered, not pending, and builds its Cloudflare port
// from the process at each run. With APP_ENV=production the port is the PLACEHOLDER: the job reads
// where it would start and writes nothing (`ip_rules.sync` raises the "not configured" notice).
test('edge.import is registered, not pending, and with the placeholder in production writes nothing', async () => {
  const job = jobs.find((j) => j.name === 'edge.import');
  expect(job?.expireInSeconds).toBeLessThan(15 * 60);
  expect(pendingJobs.map((p) => p.name)).not.toContain('edge.import');
  const statements: string[] = [];
  const sql = (strings: TemplateStringsArray) => {
    statements.push(strings.join('?').replace(/\s+/g, ' ').trim().slice(0, 40));
    return Promise.resolve([{ at: null }]);
  };
  const before = process.env.APP_ENV;
  process.env.APP_ENV = 'production';
  try {
    await job!.handle({}, { database: { sql } as never, logger: recordingLogger() });
  } finally {
    if (before === undefined) delete process.env.APP_ENV;
    else process.env.APP_ENV = before;
  }
  expect(statements).toHaveLength(1);
  expect(statements[0]).toStartWith('SELECT to_json(max(occurred_at))');
});
