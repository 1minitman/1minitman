// Built operations no test requests yet (MOD-19-QA-01b, P-0599; GAP-MOD19-10), as found by
// contract-freeze.test-support.ts: a path counts only inside a request call. Shrink-only both ways:
// contract-freeze.test.ts fails when an uncovered operation is missing here, and when a listed one
// is requested by a test (remove it). Empty before the release candidate (GAP-MOD19-10). An
// operation tested through a path built in a variable shows here too: request it with a literal or
// a template the scan reads.
export const UNCOVERED_OPERATIONS: readonly string[] = [
  'GET /admin/v1/audit/chain-status',
  'GET /admin/v1/audit/{created_at}/{id}',
  'GET /admin/v1/exports/{id}',
  'POST /admin/v1/admins/{admin_id}/deactivate',
  'POST /admin/v1/admins/{admin_id}/reactivate',
  'POST /admin/v1/admins/{admin_id}/resend-invite',
  'POST /admin/v1/admins/{admin_id}/reset-mfa',
  'POST /admin/v1/audit/chain-runs',
  'POST /admin/v1/audit/exports',
  'POST /admin/v1/billing/disputes/{id}/accept',
  'POST /admin/v1/billing/disputes/{id}/evidence-pack',
  'POST /admin/v1/billing/disputes/{id}/submit',
  'POST /admin/v1/exports/{id}/download-link',
  'POST /admin/v1/matrix/exports',
];
