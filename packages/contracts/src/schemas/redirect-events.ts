import { z } from '@hono/zod-openapi';

// `/get` and QR redirect counts from the edge (MOD-15-API-10, P-0852; TRX-626, TRX-639;
// GAP-MOD15-13; MOD-15 rule 21). The website's Pages Function batches its counts by day and
// dimension and posts them signed with the edge secret; the API adds them to `web_redirects_daily`.
// No row carries an IP, an agent or a cookie: only these dimensions and a count.

/** A campaign tag as the edge lower-cases it: at most 40 of a-z, 0-9, `_`, `.`, `-`. */
const Tag = z.string().regex(/^[a-z0-9_.-]{0,40}$/);

export const RedirectCountSchema = z
  .strictObject({
    day: z.iso.date().openapi({ description: 'UTC day, from two days ago to today.' }),
    event: z.enum(['store_redirect', 'qr_scan']),
    store: z.enum(['app_store', 'google_play', 'download', 'waitlist']),
    src: Tag,
    placement: Tag,
    campaign: Tag,
    country: z
      .string()
      .regex(/^([A-Z]{2})?$/)
      .openapi({ description: 'ISO country, or empty.' }),
    hits: z.number().int().min(1).max(1_000_000),
  })
  .openapi('RedirectCount');

/** `POST /public/v1/redirect-events`: one batch, 1 to 500 rows. */
export const RedirectEventsBatchSchema = z
  .strictObject({ rows: z.array(RedirectCountSchema).min(1).max(500) })
  .openapi('RedirectEventsBatch');
