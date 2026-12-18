import { expect, test } from 'bun:test';
import { compareCatalogue } from '../platform/catalogue';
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
  // (TRX-424) + reports.urgent_notify from 0202 (TRX-432); the database test checks the rows.
  expect(names).toHaveLength(86);
});

test('retention.purge runs media, unsubscribe tokens, report evidence, then appeal evidence (P-0652, P-0655)', () => {
  expect(retentionParts.map((part) => [part.name, part.owner])).toEqual([
    ['media', 'MOD-04'],
    ['notifications.unsubscribe_tokens', 'MOD-11'],
    ['report-evidence', 'MOD-09'],
    ['appeal-evidence', 'MOD-09'],
  ]);
  expect(jobs.filter((job) => job.name === 'retention.purge')).toHaveLength(1);
});
