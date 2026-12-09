import { describe, expect, test } from 'bun:test';
import { AdminUpdateSchema } from './admin';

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
