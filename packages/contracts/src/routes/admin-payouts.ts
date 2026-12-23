import { createRoute, z } from '@hono/zod-openapi';
import {
  AdminPayoutImportResultSchema,
  AdminPayoutImportSchema,
  AdminPayoutPageSchema,
  AdminPayoutsQuerySchema,
} from '../schemas/admin-payouts';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { RATE_LIMIT_POLICY_EXTENSION, problemResponses } from './operation';

// A23 payouts (P-0876; TRX-651; TRX-077; GAP-MOD10-04): the CSV import and the list.

const TAG = 'Admin billing: payouts (A23)';
const json = <T>(schema: T) => ({ 'application/json': { schema } });
const noStore = z.object({ 'Cache-Control': z.literal('no-store') });
const common = (permission: string) => ({
  tags: [TAG],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: permission,
  [RATE_LIMIT_POLICY_EXTENSION]: null,
});
const READ_PROBLEMS = [...ADMIN_SESSION_PROBLEMS, 'permission', 'reauth_required'] as const;

export const adminPayoutsRoute = createRoute({
  ...common('billing.read'),
  method: 'get',
  path: '/billing/payouts',
  summary: 'Payouts',
  description:
    'The imported payouts and fees, newest import first, filtered by provider and by a period that overlaps from and to.',
  request: { query: AdminPayoutsQuerySchema },
  responses: {
    ...problemResponses(...READ_PROBLEMS, 'validation'),
    200: {
      description: 'A page of payouts.',
      headers: noStore,
      content: json(AdminPayoutPageSchema),
    },
  },
});

export const adminPayoutsImportRoute = createRoute({
  ...common('billing.payouts.import'),
  method: 'post',
  path: '/billing/payouts/import',
  summary: 'Import a provider’s payouts (CSV)',
  description:
    'The canonical CSV of one provider’s payouts: a header line `provider_payout_id,amount_usd_cents,fees_usd_cents,currency,amount_minor,period_from,period_to,arrival_date,status`, then one payout a line. ' +
    'Parsed strictly: fields trimmed, RFC 4180 quotes, no formula (a field starting `=`, `+`, `-`, `@`), ISO dates, whole non-negative cents, at most `billing.payouts_import_max_rows` rows. ' +
    'Every row is checked first and the file is written all or none: 422 `validation` lists the errors by line and column. ' +
    'A payout already imported may change only its status, arrival date and fees; a changed amount, currency or period is refused for that line. ' +
    'Answers the rows inserted, updated and unchanged. Audited `billing.payouts.import` with the provider, file name and counts.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminPayoutImportSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...READ_PROBLEMS,
      'validation',
      'payload_too_large',
      'dependency_unavailable',
      'idempotency_key_required',
      'idempotency_key_reused',
      'idempotency_in_progress',
    ),
    200: {
      description: 'The counts.',
      headers: noStore,
      content: json(AdminPayoutImportResultSchema),
    },
  },
});
