import { describe, expect, test } from 'bun:test';
import { ADMIN_CATALOGUE_TYPES } from '@1minitman/contracts';
import { auditVerb, CATALOGUES, contentEtag, editableColumns, patchKind } from './definitions';

// MOD-02-API-07: the catalogue definitions, the content ETag (GAP-MOD02-16 decision 1) and the
// split of a PATCH between direct and approval fields (decision 7).

const reasons = CATALOGUES['report-reasons'];
const languages = CATALOGUES.languages;
const reason = {
  key: 'spam',
  label_key: 'report.reason.spam',
  severity: 2,
  sla_minutes: 1440,
  human_within_1h: false,
  sort: 10,
  is_active: true,
};

describe('the catalogue definitions', () => {
  test('one definition per admin type, its columns covering what writes touch', () => {
    expect(Object.keys(CATALOGUES).sort()).toEqual([...ADMIN_CATALOGUE_TYPES].sort());
    for (const d of Object.values(CATALOGUES)) {
      expect(d.type).toBeDefined();
      for (const column of [...d.createColumns, ...editableColumns(d), d.id.column]) {
        expect(d.columns).toContain(column);
      }
      // Rule 18: never deleted, deactivated instead.
      expect(d.direct).toContain('is_active');
      // Audit actions are snake case (decision 7).
      expect(d.resource).toMatch(/^[a-z_]+$/);
    }
  });

  test('approval fields and direct fields never overlap', () => {
    for (const d of Object.values(CATALOGUES)) {
      for (const field of d.approval?.fields ?? []) expect(d.direct).not.toContain(field);
    }
    expect(reasons.approval?.permission).toBe('abuse_rules.manage');
    expect(reasons.createApproval?.permission).toBe('abuse_rules.manage');
    expect(languages.approval?.permission).toBe('config.markets');
  });
});

describe('the content ETag (decision 1)', () => {
  test('16 hex characters, the same for the same content', () => {
    const etag = contentEtag(reasons, reason);
    expect(etag).toMatch(/^[0-9a-f]{16}$/);
    expect(contentEtag(reasons, { ...reason })).toBe(etag);
  });

  test('changes with every editable column', () => {
    const etag = contentEtag(reasons, reason);
    const changed = {
      label_key: 'report.reason.other',
      severity: 3,
      sla_minutes: 60,
      human_within_1h: true,
      sort: 11,
      is_active: false,
    };
    for (const [column, value] of Object.entries(changed)) {
      expect(contentEtag(reasons, { ...reason, [column]: value })).not.toBe(etag);
    }
  });

  test('a column no write can change does not change it', () => {
    const etag = contentEtag(reasons, reason);
    // The key is the id; created_at and others are not editable.
    expect(contentEtag(reasons, { ...reason, key: 'other_key' })).toBe(etag);
    expect(contentEtag(reasons, { ...reason, created_at: '2026-12-09' })).toBe(etag);
  });

  test('an absent column counts as null, not as a value', () => {
    const { sort: _sort, ...noSort } = reason;
    expect(contentEtag(reasons, noSort)).toBe(contentEtag(reasons, { ...reason, sort: null }));
  });
});

describe('the PATCH split (decision 7)', () => {
  test('direct fields only, approval fields only, or both', () => {
    expect(patchKind(reasons, { reason: 'x', label_key: 'a', sort: 1 })).toBe('direct');
    expect(patchKind(reasons, { reason: 'x', severity: 3, approver_id: 'y' })).toBe('approval');
    expect(patchKind(reasons, { reason: 'x', severity: 3, sort: 1 })).toBe('mixed');
    expect(patchKind(languages, { reason: 'x', is_app_locale: true })).toBe('approval');
    expect(patchKind(languages, { reason: 'x', aliases: [] })).toBe('direct');
  });

  test('a type with no approval fields is always direct', () => {
    expect(patchKind(CATALOGUES.prompts, { reason: 'x', sort: 1, is_active: false })).toBe(
      'direct',
    );
  });

  test('the audit verb is deactivate only when is_active turns off', () => {
    expect(auditVerb({ is_active: true }, { is_active: false })).toBe('deactivate');
    expect(auditVerb({ is_active: false }, { is_active: false })).toBe('update');
    expect(auditVerb({ is_active: true }, { sort: 2 })).toBe('update');
    expect(auditVerb({ is_active: false }, { is_active: true })).toBe('update');
  });
});
