import { describe, expect, test } from 'bun:test';
import { AdminPromptPatchSchema, AdminReportReasonPatchSchema } from './catalogues';

// An admin catalogue PATCH names at least one field besides the reason (and the approver).
describe('catalogue patches', () => {
  const reason = 'Fixing the label after review';

  test('a patch with a field passes', () => {
    expect(AdminPromptPatchSchema.safeParse({ reason, sort: 2 }).success).toBe(true);
  });

  test('a patch with only the reason is refused', () => {
    expect(AdminPromptPatchSchema.safeParse({ reason }).success).toBe(false);
  });

  test('the approver alone is not a field to change', () => {
    const approver_id = crypto.randomUUID();
    expect(AdminReportReasonPatchSchema.safeParse({ reason, approver_id }).success).toBe(false);
  });

  test('a patch without the reason is refused', () => {
    expect(AdminPromptPatchSchema.safeParse({ sort: 2 }).success).toBe(false);
  });
});
