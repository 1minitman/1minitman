import { describe, expect, test } from 'bun:test';
import { ADMIN_PERMISSION_EXTENSION } from '../routes/admin';
import { ADMIN_SAFETY_ROUTES } from '../routes/admin-safety';
import {
  AdminAbuseRuleCreateSchema,
  AdminAbuseRulePatchSchema,
  AdminCaseDecideSchema,
  AdminCaseListQuerySchema,
  AdminCaseQaSchema,
  AdminEvidenceItemSchema,
  AdminReportListQuerySchema,
} from './admin-safety';

// MOD-09-API-01b (P-0483): the admin safety contracts. The permissions are plan §4.1's; the
// schema rules are rules 13, 26, 29–31 and the QA CHECK.

const reason = 'a synthetic reason for the change';

describe('admin safety routes', () => {
  test('each route and its permission (plan §4.1, TRX-026, TRX-276)', () => {
    const table = Object.fromEntries(
      ADMIN_SAFETY_ROUTES.map((r) => [
        `${r.method.toUpperCase()} ${r.path}`,
        (r as Record<string, unknown>)[ADMIN_PERMISSION_EXTENSION],
      ]),
    );
    expect(table).toEqual({
      'GET /cases': 'cases.read',
      // P-0807: deciding needs the reasons, so cases.claim (TRX-582).
      'GET /cases/reasons': 'cases.claim',
      'GET /cases/{id}': 'cases.read',
      'GET /cases/{id}/ladder': 'cases.claim',
      'POST /cases/claim-next': 'cases.claim',
      'POST /cases/{id}/claim': 'cases.claim',
      'POST /cases/{id}/release': 'cases.claim',
      'POST /cases/{id}/assign': 'cases.assign',
      'POST /cases/{id}/decide': 'cases.claim',
      'PUT /cases/{id}/watch': 'cases.read',
      'DELETE /cases/{id}/watch': 'cases.read',
      'POST /cases/{id}/age-check': 'cases.claim',
      'POST /age-checks/{id}/decide': 'cases.claim',
      // P-0490 (GAP-MOD09-23): the ID open has its own key (migration 0102).
      'POST /age-checks/{id}/document': 'age_checks.view_document',
      'POST /cases/{id}/qa': 'cases.assign',
      'GET /reports': 'reports.read',
      'GET /reports/{id}': 'reports.read',
      'PATCH /reports/{id}': 'reports.action',
      'POST /reports/{id}/resolve': 'reports.action',
      'POST /reports/{id}/duplicate': 'reports.action',
      'POST /reports/{id}/evidence': 'conversations.read_reported',
      'GET /macros': 'cases.read',
      'POST /macros': 'macros.manage',
      'PATCH /macros/{id}': 'macros.manage',
      'DELETE /macros/{id}': 'macros.manage',
      'GET /appeals': 'appeals.decide',
      'GET /appeals/{id}': 'appeals.decide',
      'POST /appeals/{id}/claim': 'appeals.decide',
      'POST /appeals/{id}/decide': 'appeals.decide',
      'POST /appeals/{id}/evidence': 'conversations.read_reported',
      'GET /sanctions/ladder': 'sanctions.manage',
      'PUT /sanctions/ladder': 'sanctions.manage',
      'GET /sanctions/reasons': 'sanctions.manage',
      'POST /sanctions/reasons': 'sanctions.manage',
      'PATCH /sanctions/reasons/{code}': 'sanctions.manage',
      'GET /abuse-rules': 'cases.read',
      'POST /abuse-rules': 'abuse_rules.manage',
      'PATCH /abuse-rules/{id}': 'abuse_rules.manage',
      'POST /abuse-rules/{id}/test': 'cases.read',
      'POST /abuse-rules/test': 'cases.read',
      'GET /abuse-rules/{id}/hits': 'cases.read',
      'GET /risk/cross-border': 'cases.read',
      'GET /risk/identity-links': 'cases.read',
      'PATCH /risk/identity-links/{id}': 'cases.claim',
      'GET /risk/blocks': 'cases.read',
      'GET /risk/devices': 'network.read',
      'POST /risk/devices/{hash}/ban': 'users.ban',
      'POST /risk/devices/{hash}/unban': 'users.ban',
      'GET /risk/ips': 'network.read',
    });
  });

  test('rule 16: evidence answers no-store, and no admin schema is named for live messages', () => {
    for (const route of ADMIN_SAFETY_ROUTES.filter((r) => r.path.endsWith('/evidence'))) {
      const ok = (route.responses as Record<number, unknown>)[200] as {
        headers?: { shape: Record<string, unknown> };
      };
      expect(Object.keys(ok.headers?.shape ?? {})).toEqual(['Cache-Control']);
    }
    expect(Object.keys(AdminEvidenceItemSchema.shape)).not.toContain('body');
  });
});

describe('admin safety schemas', () => {
  test('rule 13: the queue sorts by priority, then due time, by default', () => {
    expect(AdminCaseListQuerySchema.parse({})).toMatchObject({
      sort: 'priority:desc',
      claimed_by: 'anyone',
    });
    expect(AdminCaseListQuerySchema.parse({ overdue: 'true', priority: '1' })).toMatchObject({
      overdue: true,
      priority: 1,
    });
    expect(AdminCaseListQuerySchema.safeParse({ priority: '6' }).success).toBe(false);
    expect(AdminReportListQuerySchema.parse({ sort: 'severity' }).sort).toBe('severity:desc');
  });

  test('a decision names a sanction-ladder step or another case decision, never an unban', () => {
    const decide = { decision: 'warn', reason_code: 'harassment', reason };
    expect(AdminCaseDecideSchema.safeParse(decide).success).toBe(true);
    expect(AdminCaseDecideSchema.safeParse({ ...decide, decision: 'unban' }).success).toBe(false);
  });

  test('QA: disagreeing needs a reason (`ck_cases_qa`)', () => {
    expect(AdminCaseQaSchema.safeParse({ verdict: 'agree', reason }).success).toBe(true);
    const bare = AdminCaseQaSchema.safeParse({ verdict: 'disagree', reason });
    expect(bare.error?.issues.map((i) => i.path.join('.'))).toEqual(['qa_reason']);
    expect(
      AdminCaseQaSchema.safeParse({ verdict: 'disagree', qa_reason: 'wrong ladder step', reason })
        .success,
    ).toBe(true);
  });

  test('rule 30: auto_restrict only for velocity and classifier rules; keyword and regex need a pattern', () => {
    const rule = {
      key: 'money.early_chat',
      name: 'Money early',
      kind: 'keyword',
      pattern: 'bank',
      applies_to: ['message_early'],
      action: 'flag',
      reason,
    };
    expect(AdminAbuseRuleCreateSchema.safeParse(rule).success).toBe(true);
    const restrict = AdminAbuseRuleCreateSchema.safeParse({ ...rule, action: 'auto_restrict' });
    expect(restrict.error?.issues.map((i) => i.path.join('.'))).toEqual(['action']);
    const velocity = {
      ...rule,
      kind: 'velocity',
      pattern: undefined,
      action: 'auto_restrict',
      threshold: { window_seconds: 86_400, count: 3 },
    };
    expect(AdminAbuseRuleCreateSchema.safeParse(velocity).success).toBe(true);
    const { key: _key, ...patch } = rule;
    const noPattern = AdminAbuseRulePatchSchema.safeParse({ ...patch, pattern: undefined });
    expect(noPattern.error?.issues.map((i) => i.path.join('.'))).toEqual(['pattern']);
    expect(AdminAbuseRuleCreateSchema.safeParse({ ...rule, key: 'No Caps' }).success).toBe(false);
  });
});
