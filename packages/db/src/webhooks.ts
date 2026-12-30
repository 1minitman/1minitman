import { sql } from 'drizzle-orm';
import type { Database } from './client';
import { webhookEvents, type WebhookEventStatus, type WebhookProvider } from './schema/webhooks';

/** One inbound event as the webhook intake stores it [TR §12]. */
export interface NewWebhookEvent {
  provider: WebhookProvider;
  eventId: string;
  eventType: string;
  signatureValid: boolean;
  payload: unknown;
  /** `received` for an event to process; `ignored` for an unused type or an invalid signature. */
  status: Extract<WebhookEventStatus, 'received' | 'ignored'>;
}

/** The stored row, as the processing queue receives it. */
export interface StoredWebhookEvent {
  id: string;
  provider: WebhookProvider;
  eventType: string;
  status: NewWebhookEvent['status'];
}

/**
 * Inserts one inbound event into `webhook_events` and returns it, or null when the event was
 * already stored: `UNIQUE (provider, event_id)` decides atomically, so parallel deliveries of one
 * event store it once [SQL].
 *
 * One exception: a row stored with an invalid signature gives way to the first correctly signed
 * copy of the same event, so a forged request that guesses an event id cannot turn the genuine
 * event into a "duplicate" (GAP-MOD00-30). A correctly signed row is never replaced.
 *
 * The table holds no member-owned rows and has no row-level security, and this is one statement,
 * so it runs on any pool without a member context (the API uses `app_api`).
 */
export const recordWebhookEvent = async (
  database: Database,
  event: NewWebhookEvent,
): Promise<StoredWebhookEvent | null> => {
  const [row] = await database.db
    .insert(webhookEvents)
    .values({
      provider: event.provider,
      eventId: event.eventId,
      eventType: event.eventType,
      signatureValid: event.signatureValid,
      // P-1038 (TRX-814, L1): an unverified body is never stored, whoever calls this; the row
      // keeps the provider, event id and type for the health board, and `{}` as its payload.
      payload: event.signatureValid ? event.payload : {},
      status: event.status,
    })
    .onConflictDoUpdate({
      target: [webhookEvents.provider, webhookEvents.eventId],
      set: {
        eventType: sql`excluded.event_type`,
        signatureValid: sql`excluded.signature_valid`,
        payload: sql`excluded.payload`,
        status: sql`excluded.status`,
        receivedAt: sql`now()`,
      },
      setWhere: sql`${webhookEvents.signatureValid} = false AND excluded.signature_valid = true`,
    })
    .returning({
      id: webhookEvents.id,
      provider: webhookEvents.provider,
      eventType: webhookEvents.eventType,
      status: webhookEvents.status,
    });
  if (!row) return null;
  return { ...row, status: row.status === 'received' ? 'received' : 'ignored' };
};

/**
 * P-1036 (TRX-812): the event ids of our own hand-off rows in `webhook_events` (the API's verify,
 * plan-change, admin, refund, dispute and trial rows; the worker's stop, refund-check and restore
 * rows; MOD-05's and MOD-16's hand-offs). The webhook intake refuses an outside event whose id
 * takes one of them, so an id with one of these prefixes was written by us.
 */
export const INTERNAL_EVENT_PREFIXES = [
  'verify:',
  'cancel:',
  'downgrade:',
  'stop:',
  'refund:',
  'refund-check:',
  'dispute:',
  'pause:',
  'resume:',
  'erasure_cancel:',
  'trial_start:',
  'admin_cancel:',
  'admin_resume:',
  'admin_pause:',
  'admin_unpause:',
  'admin_change:',
  'uncancel:',
  'restore:',
  // P-1292 (TRX-1066): billing.renewal_watch's rows, a charge it found and a renewal it missed.
  'renewal-poll:',
  'renewal-missed:',
] as const;

/** Whether an event id is one of our own hand-off rows (see INTERNAL_EVENT_PREFIXES). */
export const isInternalEventId = (eventId: string): boolean =>
  INTERNAL_EVENT_PREFIXES.some((prefix) => eventId.startsWith(prefix));

/**
 * The `payload.source` values `billing.sync` acts on as a hand-off. A row carrying one acts only
 * when its id is internal; the webhook intake refuses an outside body that names one.
 */
export const INTERNAL_SOURCES = [
  'verify',
  'cancel',
  'downgrade',
  'stop',
  'refund',
  'refund-check',
  'dispute',
  'pause',
  'resume',
  'erasure_cancel',
  'trial_start',
  'uncancel',
  'renewal_poll',
  'renewal_missed',
] as const;

/** Whether a body's `source` names one of our hand-offs. */
export const isInternalSource = (source: unknown): boolean =>
  typeof source === 'string' && (INTERNAL_SOURCES as readonly string[]).includes(source);
