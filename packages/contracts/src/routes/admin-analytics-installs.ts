import { createRoute, z } from '@hono/zod-openapi';
import {
  AdminInstallsImportResultSchema,
  AdminInstallsImportSchema,
} from '../schemas/admin-analytics-installs';
import { IdempotencyHeadersSchema } from '../schemas/headers';
import {
  ADMIN_PERMISSION_EXTENSION,
  ADMIN_SESSION_PROBLEMS,
  ADMIN_SESSION_SECURITY,
} from './admin';
import { RATE_LIMIT_POLICY_EXTENSION, problemResponses } from './operation';

// `/admin/v1/analytics/installs/import` (MOD-18-API-07, P-0980, TRX-755; GAP-MOD18-04).

const json = <T>(schema: T) => ({ 'application/json': { schema } });
const noStore = z.object({ 'Cache-Control': z.literal('no-store') });

export const adminInstallsImportRoute = createRoute({
  tags: ['Admin analytics'],
  security: ADMIN_SESSION_SECURITY,
  [ADMIN_PERMISSION_EXTENSION]: 'analytics.schedules.manage',
  [RATE_LIMIT_POLICY_EXTENSION]: null,
  method: 'post',
  path: '/analytics/installs/import',
  summary: 'Import store installs (CSV)',
  description:
    'Store-reported installs typed in by an admin until the store-report job has its keys (`source = manual`). The canonical CSV: a header line `day,platform,country,installs,campaign`, then one row a line. ' +
    'Parsed strictly: fields trimmed, RFC 4180 quotes, no formula (a field starting `=`, `+`, `-`, `@`, a tab or a carriage return), ISO days, platform `ios` or `android`, a country the catalogue knows, whole installs not negative, `campaign` optional, one row per day, platform, country and campaign, at most `analytics.installs_import_max_rows` rows. ' +
    'Every row is checked first and the file is written all or none: 422 `validation` lists the errors by line and column, never echoing a cell. ' +
    'A row the store already reported (`store_report` or `api`) is refused for that line: store figures win; a manual row already there is replaced. ' +
    'Answers the rows inserted, updated and unchanged. Audited `analytics.installs.import` with the file name and the counts.',
  request: {
    headers: IdempotencyHeadersSchema,
    body: { content: json(AdminInstallsImportSchema), required: true },
  },
  responses: {
    ...problemResponses(
      ...ADMIN_SESSION_PROBLEMS,
      'permission',
      'reauth_required',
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
      content: json(AdminInstallsImportResultSchema),
    },
  },
});
