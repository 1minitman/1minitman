import { z } from '@hono/zod-openapi';
import { CursorQuerySchema, cursorPage } from './pagination';

// D16: a member's activity inbox (MOD-11-API-03; MOD-11 rule 3; TRX-151, TRX-190;
// GAP-MOD11-71).

/**
 * One row of `inbox_items`. The client renders the title and body from the template's keys and
 * `params` (TRX-190 (9), correcting the plan's "rendered title, body"). The actor is not in the
 * contract until a module writes `actor_user_id` (GAP-MOD11-71).
 */
export const ActivityItemSchema = z
  .object({
    id: z.uuid(),
    template_code: z.string().regex(/^N[0-9]{2}$/),
    title_key: z.string(),
    body_key: z.string(),
    /** The values the keys name; never a sealed parameter (TRX-151). */
    params: z.record(z.string(), z.unknown()),
    /** A screen code of the app (STD-18 §7.2). */
    deep_link: z.string(),
    group_key: z.string().nullable(),
    read_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
  })
  .openapi('ActivityItem');
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

/** Newest first. */
export const ActivityQuerySchema = CursorQuerySchema;

export const ActivityPageSchema = cursorPage(ActivityItemSchema)
  .extend({
    /** The member's unread rows, all pages. */
    unread_count: z.number().int().nonnegative(),
  })
  .openapi('ActivityPage');
export type ActivityPage = z.infer<typeof ActivityPageSchema>;
