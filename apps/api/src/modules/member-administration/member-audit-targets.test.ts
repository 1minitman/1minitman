import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AUDIT_TARGET_KEY_TABLES,
  MEMBER_AUDIT_TARGETS,
  MEMBER_ID_AUDIT_TARGETS,
  MEMBER_ROW_AUDIT_TARGETS,
} from './domain/member-360';
import { memberAuditMatch } from './infrastructure/member-360-store';

// P-1042 (TRX-818), survey P-1040 identity M1: the A10 Audit tab and the timeline read every
// audit target type that names a member. Rows are written under many kinds (`user`, `profile`,
// `reverification_request`, …), so this file scans every apps/api writer's `targetType` and fails
// on a kind that is neither read for the member (`MEMBER_AUDIT_TARGETS`) nor listed below as one
// that names no member. A new writer is then classified on purpose, never missed silently.

const SRC = new URL('../../', import.meta.url).pathname;

/**
 * Target kinds whose row names no member: the console's own objects, catalogues and content,
 * or a row shared by many members or none (a device fingerprint, a group, a meetup), or one
 * kept apart from the member on purpose (research participants are pseudonyms; waitlist entries,
 * beta invites and e-mail suppressions belong to an address, not an account).
 */
const NO_MEMBER_TARGETS = new Set<string>([
  'abuse_rules',
  'admin_approval',
  'admin_export',
  'admin_exports',
  'admin_macros',
  'admin_mfa_factor',
  'admin_notification',
  'admin_role',
  'admin_saved_view',
  'admin_security_alert',
  'admin_session',
  'admin_test_destinations',
  'admin_trusted_device',
  'admin_user',
  'admin_user_role',
  'analytics_report',
  'analytics_schedule',
  'app_versions',
  'beta_invites',
  'broadcast_campaigns',
  'cities',
  'countries',
  'decision_reasons',
  'email_suppressions',
  'feature_flag_overrides',
  'feature_flags',
  'group',
  'help_articles',
  'help_categories',
  'i18n_publish',
  'i18n_string',
  'in_app_announcements',
  'investor_document_grants',
  'investor_documents',
  'ip_access_rules',
  'job_applications',
  'job_run_requests',
  'journal_authors',
  'journal_categories',
  'language',
  'legal_documents',
  'maintenance_windows',
  'media_library',
  'meetup',
  'notification_templates',
  'payouts',
  'press_items',
  'prices',
  'rate_limit_policies',
  'reconciliation_items',
  'redirects',
  'remote_config',
  'report_reason',
  'research_finding',
  'research_participant',
  'research_session',
  'research_study',
  'risk_device',
  'role_entitlements',
  'security_detections',
  'security_incident',
  'site_blocks',
  'site_settings',
  'spotlight_rotation',
  'store_installs_daily',
  'stories',
  'vendor_settings',
  'venue',
  'waitlist_entries',
  'webhook_events',
]);

/**
 * Writers whose `targetType` is not a literal or a constant: each passes a kind from a closed set
 * of its own module that names no member (catalogue resources, CMS tables and entities), the
 * approval engine (the executors' literals are scanned where they are declared) and the audit
 * writer itself. A new dynamic writer fails until it is looked at.
 */
const DYNAMIC_WRITERS = new Set<string>([
  'modules/admin-access/infrastructure/approval-engine.ts: executor.targetType',
  'modules/admin-access/infrastructure/audit-writer.ts: entry.targetType',
  'modules/catalogues/infrastructure/catalogue-repository.ts: d.resource',
  'modules/cms/infrastructure/cms-store.ts: table',
  'modules/cms/infrastructure/publishing-store.ts: input.entityType',
]);

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.test.ts') &&
      !entry.name.includes('test-support')
      ? [path]
      : [];
  });

interface Writer {
  file: string;
  /** The kinds the writer can write: one for a literal, every value a constant may name. */
  kinds: string[];
  /** The expression, for a writer whose kind is neither a literal nor a constant. */
  dynamic?: string;
}

/** Every `const NAME = 'kind'` in the tree, by name (one name may have a value per module). */
const constantsIn = (files: { file: string; text: string }[]) => {
  const all = new Map<string, Set<string>>();
  const byFile = new Map<string, Map<string, string>>();
  for (const { file, text } of files) {
    const own = new Map<string, string>();
    for (const m of text.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*'([a-z0-9_]+)'/g)) {
      own.set(m[1]!, m[2]!);
      all.set(m[1]!, (all.get(m[1]!) ?? new Set()).add(m[2]!));
    }
    byFile.set(file, own);
  }
  return { all, byFile };
};

const scanWriters = (): Writer[] => {
  const files = sources(SRC).map((path) => ({
    file: relative(SRC, path),
    text: readFileSync(path, 'utf8'),
  }));
  const { all, byFile } = constantsIn(files);
  const writers: Writer[] = [];
  for (const { file, text } of files) {
    for (const m of text.matchAll(/\btargetType\s*[?]?:\s*([^,\n}]+)/g)) {
      const value = m[1]!.trim();
      // Not a writer: a type (`targetType: string;`) or a read of the column.
      if (/^string\b/.test(value) || /^admin(?:AuditLog|Approvals)\.targetType$/.test(value)) {
        continue;
      }
      const literal = /^'([a-z0-9_.]+)'$/.exec(value);
      if (literal) {
        writers.push({ file, kinds: [literal[1]!] });
        continue;
      }
      if (/^[A-Z][A-Z0-9_]*$/.test(value)) {
        const own = byFile.get(file)?.get(value);
        // An imported constant: every value the name has anywhere, so none slips through.
        writers.push({ file, kinds: own ? [own] : [...(all.get(value) ?? [])] });
        continue;
      }
      writers.push({ file, kinds: [], dynamic: value });
    }
  }
  return writers;
};

const dialect = new PgDialect();
const MEMBER = '00000000-0000-4000-8000-000000000000';

describe('P-1042: the member audit target types match every writer that names a member', () => {
  const writers = scanWriters();

  test('positive control: the scan finds the known writers of each member-naming kind', () => {
    // 293 `targetType` writers in apps/api at develop f20cffc50; a broken scan finds few or none.
    expect(writers.length).toBeGreaterThanOrEqual(250);
    const found = (kind: string) => writers.filter((w) => w.kinds.includes(kind)).length;
    // Survey P-1040 finding 1's kinds, each with at least the writers it names.
    expect(found('user')).toBeGreaterThanOrEqual(7);
    expect(found('users')).toBeGreaterThanOrEqual(8);
    expect(found('profile')).toBeGreaterThanOrEqual(3);
    for (const kind of [
      'account_restriction',
      'reverification_request',
      'entitlement_grant',
      'billing_credit',
      'badge_application',
      'age_verification_request',
      'privacy_requests',
    ]) {
      expect({ kind, found: found(kind) > 0 }).toEqual({ kind, found: true });
    }
    // A constant resolves to its value: privacy's `TARGET = 'privacy_requests'`.
    expect(
      writers.some(
        (w) => w.file.startsWith('modules/privacy/') && w.kinds.includes('privacy_requests'),
      ),
    ).toBe(true);
  });

  test('every target kind a writer uses is read for the member or named as naming no member', () => {
    const member = new Set(MEMBER_AUDIT_TARGETS);
    const unclassified = [
      ...new Set(
        writers.flatMap((w) => w.kinds).filter((k) => !member.has(k) && !NO_MEMBER_TARGETS.has(k)),
      ),
    ].sort();
    expect(unclassified).toEqual([]);
    // Every writer resolves to at least one kind unless it is a known dynamic one.
    const dynamic = [
      ...new Set(
        writers
          .filter((w) => w.kinds.length === 0)
          .map((w) => `${w.file}: ${w.dynamic ?? '(unresolved constant)'}`),
      ),
    ].sort();
    expect(dynamic).toEqual([...DYNAMIC_WRITERS].sort());
  });

  test('the two lists never overlap, and every member kind the store reads has a writer', () => {
    for (const kind of MEMBER_AUDIT_TARGETS) {
      expect({ kind, both: NO_MEMBER_TARGETS.has(kind) }).toEqual({ kind, both: false });
      expect({ kind, written: writers.some((w) => w.kinds.includes(kind)) }).toEqual({
        kind,
        written: true,
      });
    }
    expect(new Set(MEMBER_AUDIT_TARGETS).size).toBe(MEMBER_AUDIT_TARGETS.length);
  });

  test('the audit match names every kind: the member-id kinds by id, each row kind through its key table', () => {
    const query = dialect.sqlToQuery(memberAuditMatch(MEMBER));
    for (const kind of MEMBER_ID_AUDIT_TARGETS) expect(query.params).toContain(kind);
    for (const kind of MEMBER_ROW_AUDIT_TARGETS) expect(query.params).toContain(kind);
    for (const table of AUDIT_TARGET_KEY_TABLES) {
      expect({ table, read: query.sql.includes(`FROM ${table} `) }).toEqual({ table, read: true });
    }
    // One OR branch per row kind, one for the member-id kinds, one for a multi-match search.
    expect(query.sql.split(' OR (').length).toBe(MEMBER_ROW_AUDIT_TARGETS.length + 2);
    // A report names the reported member only, never its reporter (MOD-09 rule 1).
    expect(query.sql).toContain('reported_user_id');
    expect(query.sql).not.toContain('reporter_id');
  });
});
