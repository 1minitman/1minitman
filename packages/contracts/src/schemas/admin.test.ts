import { describe, expect, test } from 'bun:test';
import {
  AdminApprovalCountQuerySchema,
  AdminApprovalListQuerySchema,
  AdminLoginAttemptListQuerySchema,
  AdminUpdateSchema,
} from './admin';

// The admin schemas are exercised through the API's route tests; this file covers the one rule a
// schema holds itself, now that another contracts test loads this module (MOD-11-API-04a).

describe('AdminUpdateSchema', () => {
  const reason = 'a synthetic reason for the change';

  test('changes at least one name', () => {
    expect(AdminUpdateSchema.safeParse({ reason, display_name: 'Ada' }).success).toBe(true);
    const none = AdminUpdateSchema.safeParse({ reason });
    expect(none.success).toBe(false);
    expect(none.error?.issues.map((issue) => issue.path.join('.'))).toContain('full_name');
  });
});

describe('AdminLoginAttemptListQuerySchema (GAP-MOD01-64, TRX-201)', () => {
  const parse = (query: Record<string, string>) =>
    AdminLoginAttemptListQuerySchema.safeParse(query);

  test('`to` must come after `from`; either alone is fine', () => {
    const from = '2026-12-10T10:00:00Z';
    expect(parse({ from, to: '2026-12-10T10:00:01Z' }).success).toBe(true);
    const same = parse({ from, to: from });
    expect(same.success).toBe(false);
    expect(same.error?.issues[0]?.path).toEqual(['to']);
    expect(parse({ from }).success).toBe(true);
    expect(parse({ to: from }).success).toBe(true);
  });

  test('the filters: result, step, admin and network', () => {
    expect(parse({}).data?.sort).toBe('created_at:desc');
    expect(parse({ success: 'false', step: 'mfa' }).success).toBe(true);
    expect(parse({ success: 'no' }).success).toBe(false);
    expect(parse({ admin_id: 'not-a-uuid' }).success).toBe(false);
    expect(parse({ network: '102.89.34.0/24' }).success).toBe(true);
    expect(parse({ network: 'not a network' }).success).toBe(false);
  });
});

describe('AdminApprovalListQuerySchema (GAP-MOD01-45, -46)', () => {
  const parse = (query: Record<string, string>) => AdminApprovalListQuerySchema.safeParse(query);

  test('newest first by default; a bare field takes its first listed direction', () => {
    expect(parse({}).data?.sort).toBe('requested_at:desc');
    expect(parse({ sort: 'requested_at' }).data?.sort).toBe('requested_at:desc');
    expect(parse({ sort: 'expires_at' }).data?.sort).toBe('expires_at:asc');
    expect(parse({ sort: 'expires_at:desc' }).data?.sort).toBe('expires_at:desc');
    expect(parse({ sort: 'reason:asc' }).success).toBe(false);
  });

  test('`to` must come after `from`', () => {
    const from = '2026-12-10T10:00:00Z';
    expect(parse({ from, to: '2026-12-10T10:00:01Z' }).success).toBe(true);
    const same = parse({ from, to: from });
    expect(same.success).toBe(false);
    expect(same.error?.issues[0]?.path).toEqual(['to']);
    expect(parse({ from }).success).toBe(true);
    expect(parse({ requester_id: 'not-a-uuid' }).success).toBe(false);
  });

  test('the count takes the waiting tab only', () => {
    expect(AdminApprovalCountQuerySchema.parse({})).toEqual({ tab: 'waiting' });
    expect(AdminApprovalCountQuerySchema.safeParse({ tab: 'mine' }).success).toBe(false);
  });
});
