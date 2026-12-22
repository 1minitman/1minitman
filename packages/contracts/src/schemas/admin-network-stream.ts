import { z } from '@hono/zod-openapi';

// The A32 Live view's stream (MOD-17-API-03b, P-0845; TRX-619; MOD-17 plan §3.2, §4.1, §4.2,
// rules 10 and 11; [ADM A32], [ADM §1.6]): the sampled requests, as they are taken, while the tab
// is open. Sampled: every 5xx and 1% of the rest. Prefixes only, never an address or a member id.

const StatusClassSchema = z.coerce.number().pipe(z.literal([1, 2, 3, 4, 5]));

/** The Live filters (route, status class, platform, country), applied on the server per stream. */
export const AdminNetworkStreamQuerySchema = z
  .object({
    route_key: z.string().min(1).max(200).optional(),
    status_class: StatusClassSchema.optional(),
    platform: z.string().min(1).max(40).optional(),
    country: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
  })
  .openapi('AdminNetworkStreamQuery');
export type AdminNetworkStreamQuery = z.infer<typeof AdminNetworkStreamQuerySchema>;

/** One sampled request, as the Live table shows it, and nothing more. */
export const NetworkLiveSampleSchema = z
  .object({
    /** Always true: the view says it is sampled (rule 11). */
    sampled: z.literal(true),
    at: z.iso.datetime({ offset: true }),
    method: z.string(),
    route_key: z.string(),
    status: z.number().int(),
    latency_ms: z.number().int(),
    platform: z.string().nullable(),
    app_version: z.string().nullable(),
    /** A /24 or /48 prefix, never an address (rule 10). */
    ip_prefix: z.string().nullable(),
    error_code: z.string().nullable(),
    country: z.string().nullable(),
  })
  .strict()
  .openapi('NetworkLiveSample');
export type NetworkLiveSample = z.infer<typeof NetworkLiveSampleSchema>;

export const AdminNetworkStreamEventSchema = z
  .object({
    type: z.literal('network.sample'),
    data: NetworkLiveSampleSchema,
    at: z.iso.datetime({ offset: true }),
  })
  .openapi('AdminNetworkStreamEvent');
