import { z } from '@hono/zod-openapi';
import { METRIC_IDS } from '../analytics/metrics';

// `GET /admin/v1/analytics/definitions` (MOD-18-API-03, P-0957, TRX-732; plan §3.5 metric
// registry, rule 17): every registered metric with its definition's `i18n_strings` key, so the
// console shows the text under a tile or chart from the same registry the API counts by.

export const AdminMetricDefinitionSchema = z
  .object({
    id: z.enum(METRIC_IDS as unknown as [string, ...string[]]),
    area: z.enum(['growth', 'matching', 'safety', 'queues', 'revenue', 'access']),
    unit: z.enum(['count', 'rate', 'usd_cents', 'minutes']),
    /** Counts members: 1–9 is shown as "<10" (rule 12). */
    member_count: z.boolean(),
    /** The data path it is counted from. */
    source: z.string(),
    /** The `i18n_strings` key of the definition text (`admin.metric.<id>`). */
    i18n_key: z.string(),
  })
  .openapi('AdminMetricDefinition');

export const AdminMetricDefinitionsSchema = z
  .object({ items: z.array(AdminMetricDefinitionSchema) })
  .openapi('AdminMetricDefinitions');

export type AdminMetricDefinitions = z.infer<typeof AdminMetricDefinitionsSchema>;
