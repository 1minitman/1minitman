import { z } from '@hono/zod-openapi';
import { TimestampSchema } from './primitives';

/*
 * `POST /v1/events` (MOD-18 plan §4.1, rules 1–10; TRX-041, TRX-173; GAP-MOD18-19). One batch of
 * product events from the member app or the web app. The name is any string here: an unknown name
 * is dropped and counted by the API, never refused, so a catalogue change cannot break an old app
 * (rule 5). How many events one batch may hold is the remote-config key
 * `analytics.batch_max_events` (GAP-MOD18-18), so it is not a schema bound.
 */

export const EventInSchema = z
  .object({
    /** Client-generated; the API drops a second event with the same id (rule 8). */
    id: z.uuid(),
    name: z.string().min(1).max(80),
    /** Client time; the API clamps a future or too-old time to the request time (rule 7). */
    occurred_at: TimestampSchema,
    /** The client's analytics session, not the sign-in session. */
    session_id: z.uuid().nullable().optional(),
    /** Checked against the event's catalogue schema; unknown keys are removed (rule 6). */
    properties: z.record(z.string(), z.unknown()).optional(),
  })
  .openapi('EventIn');
export type EventIn = z.infer<typeof EventInSchema>;

export const EventBatchRequestSchema = z
  .object({ events: z.array(EventInSchema).min(1) })
  .openapi('EventBatchRequest');
export type EventBatchRequest = z.infer<typeof EventBatchRequestSchema>;

export const EventBatchResponseSchema = z
  .object({
    /** Events stored. */
    accepted: z.number().int().min(0),
    /** Events not stored: no consent, unknown name, invalid properties or already received. */
    dropped: z.number().int().min(0),
  })
  .openapi('EventBatchResponse');
export type EventBatchResponse = z.infer<typeof EventBatchResponseSchema>;
