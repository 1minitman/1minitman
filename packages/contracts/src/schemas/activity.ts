import { z } from '@hono/zod-openapi';
import { ThreadOtherSchema } from './messaging';
import { CursorQuerySchema, cursorPage } from './pagination';

// D16: a member's activity inbox (MOD-11-API-03; MOD-11 rule 3; TRX-151, TRX-190;
// GAP-MOD11-71; P-1416, TRX-1191: broadcast rows).

/**
 * One template row of `inbox_items`. The client renders the title and body from the template's keys
 * and `params` (TRX-190 (9), correcting the plan's "rendered title, body"). P-1415 (TRX-1190;
 * GAP-MOD11-71): `actor` is the member the row is about, as the chat thread shows another member.
 */
export const ActivityTemplateItemSchema = z
  .object({
    /** P-1416: a template's row (the client renders it from the keys). */
    kind: z.literal('template'),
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
    /**
     * The member the row is about (the liker, the sender, the inviter), as the chat thread's
     * header shows them. Null when the row names no one, or when the viewer may not see them: a
     * block either way, the viewer's own Hide, a hidden profile, or an account that is not live.
     */
    actor: ThreadOtherSchema.nullable(),
  })
  .openapi('ActivityTemplateItem');

/**
 * P-1416 (TRX-1191, migration 0377; GAP-MOD11-53): one broadcast row of `inbox_items`: a
 * broadcast's own in-app content (A26), the copy the member was sent in their locale, else English.
 * Plain text, shown as written. `broadcast_id` is the one a push of the same broadcast carries in
 * its `data` (STD-18 §5.2), so the app can match the two. A broadcast is about no other member, so
 * it has no actor.
 */
export const ActivityBroadcastItemSchema = z
  .object({
    kind: z.literal('broadcast'),
    id: z.uuid(),
    broadcast_id: z.uuid(),
    title: z.string().min(1).max(80),
    body: z.string().min(1).max(500),
    /** A screen code of the app (STD-18 §7.2), or empty: open D16. */
    deep_link: z.string(),
    group_key: z.null(),
    read_at: z.iso.datetime().nullable(),
    created_at: z.iso.datetime(),
    actor: z.null(),
  })
  .openapi('ActivityBroadcastItem');

/** One row of `inbox_items`: a template's or a broadcast's (`kind`). */
export const ActivityItemSchema = z
  .discriminatedUnion('kind', [ActivityTemplateItemSchema, ActivityBroadcastItemSchema])
  .openapi('ActivityItem');
export type ActivityItem = z.infer<typeof ActivityItemSchema>;
export type ActivityTemplateItem = z.infer<typeof ActivityTemplateItemSchema>;
export type ActivityBroadcastItem = z.infer<typeof ActivityBroadcastItemSchema>;

/** Newest first. */
export const ActivityQuerySchema = CursorQuerySchema;

export const ActivityPageSchema = cursorPage(ActivityItemSchema)
  .extend({
    /** The member's unread rows, all pages. */
    unread_count: z.number().int().nonnegative(),
  })
  .openapi('ActivityPage');
export type ActivityPage = z.infer<typeof ActivityPageSchema>;
