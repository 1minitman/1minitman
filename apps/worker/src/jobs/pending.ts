import type { PendingJob } from '../platform/catalogue';

/**
 * Catalogued jobs whose handlers are not built yet, with the module that builds each one
 * (master plan section 6.7 for the 66 baseline rows; TRX-049 for the four rows of migration 0007;
 * TRX-127 for `i18n.publish` of migration 0015; TRX-131 for the two rows of migration 0018).
 * When a module adds a handler to `./index.ts` it removes the job from this list; the catalogue
 * test fails while a job is in both, or in neither.
 */
export const pendingJobs: readonly PendingJob[] = [
  { name: 'restrictions.expire', owner: 'MOD-05' },
  { name: 'carrier.recheck', owner: 'MOD-06', task: 'MOD-06-API-09 (deferred)' },
  { name: 'feed.refill', owner: 'MOD-07' },
  { name: 'billing.grace', owner: 'MOD-10' },
  { name: 'billing.reconcile', owner: 'MOD-10' },
  { name: 'billing.trial_reminder', owner: 'MOD-10' },
  { name: 'briefing.refresh', owner: 'MOD-10' },
  { name: 'entitlements.reconcile', owner: 'MOD-10' },
  { name: 'invoices.render', owner: 'MOD-10', task: 'MOD-10-WRK-02' },
  { name: 'lapse.purge', owner: 'MOD-10' },
  { name: 'offers.end', owner: 'MOD-10', task: 'GAP-EXE00-04' },
  { name: 'offers.pool_watch', owner: 'MOD-10', task: 'GAP-EXE00-04' },
  { name: 'offers.purge_identifiers', owner: 'MOD-10', task: 'GAP-EXE00-04' },
  { name: 'webhooks.retry', owner: 'MOD-10' },
  { name: 'newsletter.purge', owner: 'MOD-11' },
  { name: 'group_invites.expire', owner: 'MOD-12', task: 'GAP-MOD00-33' },
  { name: 'checkin.due', owner: 'MOD-13' },
  { name: 'checkin.escalate', owner: 'MOD-13' },
  { name: 'meetup.reminders', owner: 'MOD-13' },
  { name: 'safety.location.purge', owner: 'MOD-13' },
  { name: 'share_links.expire', owner: 'MOD-13' },
  { name: 'contact.retention', owner: 'MOD-14' },
  { name: 'help.stale_review', owner: 'MOD-14' },
  { name: 'web_uploads.purge', owner: 'MOD-14' },
  { name: 'web_uploads.scan', owner: 'MOD-14', task: 'GAP-MOD14-15' },
  { name: 'applications.purge', owner: 'MOD-15' },
  { name: 'beta_invites.expire', owner: 'MOD-15' },
  { name: 'careers.close', owner: 'MOD-15' },
  { name: 'cms.media.process', owner: 'MOD-15', task: 'MOD-15-WRK-01' },
  { name: 'content.schedule', owner: 'MOD-15' },
  { name: 'media.expiry', owner: 'MOD-15' },
  { name: 'site.publish', owner: 'MOD-15' },
  { name: 'site.rebuild', owner: 'MOD-15', task: 'MOD-15-WRK-01' },
  { name: 'stories.withdraw', owner: 'MOD-15' },
  { name: 'waitlist.notify_launch', owner: 'MOD-15' },
  { name: 'waitlist.purge', owner: 'MOD-15' },
  { name: 'deletion.remind', owner: 'MOD-16' },
  { name: 'erasure.run', owner: 'MOD-16' },
  { name: 'export.build', owner: 'MOD-16' },
  { name: 'exports.purge', owner: 'MOD-16' },
  { name: 'holds.review', owner: 'MOD-16' },
  { name: 'sensitive.erase', owner: 'MOD-16' },
  { name: 'edge.import', owner: 'MOD-17' },
  { name: 'ip_rollups.purge', owner: 'MOD-17' },
  { name: 'ip_rules.sync', owner: 'MOD-17' },
  { name: 'security.detect', owner: 'MOD-17' },
  { name: 'exports.scheduled', owner: 'MOD-18' },
  { name: 'stats.refresh', owner: 'MOD-18' },
];
