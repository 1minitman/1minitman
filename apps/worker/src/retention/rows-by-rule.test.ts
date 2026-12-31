import { describe, expect, test } from 'bun:test';
import { mediaRetentionPart } from '../media/purge';
import { ageCheckIdRetentionPart } from './age-check-ids';
import { appealEvidenceRetentionPart } from './appeal-evidence';
import { cmsArchivedMediaPart } from './cms-media';
import { deletedGroupsRetentionPart, groupInvitesRetentionPart } from './group-purges';
import { rowsByRuleOf, type RetentionPart } from './parts';
import { privacyEvidenceRetentionPart } from './privacy-evidence';
import { reportEvidenceRetentionPart } from './report-evidence';
import {
  authRecordsRetentionPart,
  meetupSharesRetentionPart,
  notificationHistoryRetentionPart,
  securityIncidentsRetentionPart,
  supportRetentionPart,
  vendorHealthChecksRetentionPart,
} from './time-purges';

// P-1333 (GAP-MOD16-56; review of #1265): each part's map from its counts to the rows deleted per
// rule. Pure functions of the counts: the parts are built with storage that is never read.

const noStorage = (): never => {
  throw new Error('rowsByRule must not read storage');
};

const rowsOf = (part: RetentionPart, counts: Record<string, number>) => {
  if (!part.rowsByRule) throw new Error(`${part.name} has no rowsByRule`);
  return part.rowsByRule(counts);
};

describe('rowsByRuleOf (P-1333)', () => {
  const map = rowsByRuleOf({ a: ['x', 'y'], b: ['z'] });

  test('sums each rule’s keys and nothing else', () => {
    expect(map({ x: 2, y: 3, z: 4, held: 9 })).toEqual({ a: 5, b: 4 });
  });

  test('leaves out a rule whose keys are missing or not whole numbers from 0, never a 0', () => {
    expect(map({ skipped: 1 })).toEqual({});
    expect(map({ x: 2, z: 1 })).toEqual({ b: 1 });
    expect(map({ x: 2, y: 1.5, z: -1 })).toEqual({});
    expect(map({ x: 0, y: 0, z: 0 })).toEqual({ a: 0, b: 0 });
  });
});

describe('each part’s rowsByRule (P-1333)', () => {
  test('media: soft-deleted assets only, never held, flagged, answers, raw uploads or abandoned', () => {
    const part = mediaRetentionPart({ storage: noStorage, appEnv: 'test' });
    expect(
      rowsOf(part, {
        abandoned: 1,
        assets: 2,
        flagged: 3,
        rawUploads: 4,
        voiceAnswers: 5,
        removedAnswers: 6,
        held: 7,
      }),
    ).toEqual({ media_soft_deleted: 2 });
    expect(rowsOf(part, { skipped: 1 })).toEqual({});
  });

  test('support.closed: tickets and feedback to support, votes to help_article_votes', () => {
    expect(rowsOf(supportRetentionPart(), { tickets: 3, feedback: 4, help_votes: 5 })).toEqual({
      support: 7,
      help_article_votes: 5,
    });
  });

  test('groups.deleted: the groups, not their DM requests or the held ones', () => {
    expect(rowsOf(deletedGroupsRetentionPart(), { groups: 2, requests: 6, held: 3 })).toEqual({
      groups_deleted: 2,
    });
    expect(rowsOf(groupInvitesRetentionPart(), { invites: 8 })).toEqual({ group_invites: 8 });
  });

  test('evidence parts: rows deleted, not assets released or rows held', () => {
    const counts = { evidence: 4, assetsReleased: 2, held: 9 };
    expect(rowsOf(reportEvidenceRetentionPart(), counts)).toEqual({ evidence: 4 });
    expect(rowsOf(appealEvidenceRetentionPart(), counts)).toEqual({ evidence: 4 });
  });

  test('age-check-ids: IDs cleared, not assets released or held; nothing when skipped', () => {
    const part = ageCheckIdRetentionPart({ storage: noStorage, appEnv: 'test' });
    expect(rowsOf(part, { purged: 3, assetsReleased: 2, held: 5 })).toEqual({ age_check_id: 3 });
    expect(rowsOf(part, { skipped: 1 })).toEqual({});
  });

  test('privacy-evidence: closed and unattached files, not held', () => {
    const part = privacyEvidenceRetentionPart({ storage: noStorage, appEnv: 'test' });
    expect(rowsOf(part, { closed: 2, unattached: 1, held: 4 })).toEqual({ privacy_evidence: 3 });
  });

  test('cms-media: the three purged cohorts, not archived or kept items', () => {
    const part = cmsArchivedMediaPart({ storage: noStorage, appEnv: 'test' });
    expect(
      rowsOf(part, {
        purgedWithdrawn: 1,
        purgedArchived: 2,
        archived: 3,
        held: 4,
        keptLive: 5,
        purgedAbandoned: 6,
        keptAttached: 7,
      }),
    ).toEqual({ cms_archived_media: 9 });
  });

  test('time parts: every table they delete from, per their one rule', () => {
    expect(
      rowsOf(authRecordsRetentionPart(), {
        otp_challenges: 1,
        login_attempts: 2,
        account_lockouts: 3,
        refresh_tokens: 4,
      }),
    ).toEqual({ auth_records: 10 });
    expect(
      rowsOf(notificationHistoryRetentionPart(), { notifications: 2, inbox_items: 5 }),
    ).toEqual({ feed_notifications: 7 });
    expect(rowsOf(meetupSharesRetentionPart(), { share_links: 3 })).toEqual({ meetup_shares: 3 });
    expect(rowsOf(vendorHealthChecksRetentionPart(), { checks: 4 })).toEqual({
      vendor_health_checks: 4,
    });
    expect(rowsOf(securityIncidentsRetentionPart(), { incidents: 1 })).toEqual({
      security_incidents: 1,
    });
  });

  test('every mapped rule is one of the part’s own rules', () => {
    const parts: RetentionPart[] = [
      mediaRetentionPart({ storage: noStorage, appEnv: 'test' }),
      reportEvidenceRetentionPart(),
      appealEvidenceRetentionPart(),
      ageCheckIdRetentionPart({ storage: noStorage, appEnv: 'test' }),
      authRecordsRetentionPart(),
      notificationHistoryRetentionPart(),
      supportRetentionPart(),
      meetupSharesRetentionPart(),
      vendorHealthChecksRetentionPart(),
      securityIncidentsRetentionPart(),
      privacyEvidenceRetentionPart({ storage: noStorage, appEnv: 'test' }),
      deletedGroupsRetentionPart(),
      groupInvitesRetentionPart(),
      cmsArchivedMediaPart({ storage: noStorage, appEnv: 'test' }),
    ];
    // Every key any part counts, each 1, so each rule maps.
    const all = Object.fromEntries(
      [
        'assets',
        'evidence',
        'purged',
        'otp_challenges',
        'login_attempts',
        'account_lockouts',
        'refresh_tokens',
        'notifications',
        'inbox_items',
        'tickets',
        'feedback',
        'help_votes',
        'share_links',
        'checks',
        'incidents',
        'closed',
        'unattached',
        'groups',
        'invites',
        'purgedWithdrawn',
        'purgedArchived',
        'purgedAbandoned',
      ].map((key) => [key, 1]),
    );
    for (const part of parts) {
      const mapped = Object.keys(rowsOf(part, all));
      expect({ part: part.name, rules: [...mapped].sort() }).toEqual({
        part: part.name,
        rules: [...(part.rules ?? [])].sort(),
      });
    }
  });
});
