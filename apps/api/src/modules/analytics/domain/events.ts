import {
  eventEntry,
  isEventName,
  type CatalogueEntry,
  type EventIn,
  type EventName,
} from '@1minitman/contracts';
import type { z } from 'zod';

// MOD-18 plan §4.3 rules 4 to 8: which events of a batch may be stored, and how. Pure: no clock,
// no store; the application supplies the request time.

/** Raw events are kept 13 months (TR §16.1; 1MM-DB-06 retention table). */
export const RETENTION_MONTHS = 13;

/** Why an event was not stored; logged as counts (rule 5). */
export type DropReason =
  'no_consent' | 'unknown_name' | 'not_client_event' | 'invalid_properties' | 'duplicate';

/** An event that passed the catalogue, ready for the member context. */
export interface ScreenedEvent {
  id: string;
  name: string;
  /** From the catalogue, never from the client (rule 4). */
  screenCode: string | null;
  occurredAt: Date;
  sessionId: string | null;
  properties: Record<string, unknown>;
}

export interface Screening {
  kept: ScreenedEvent[];
  dropped: DropReason[];
}

/** The oldest client time kept as sent; anything older is clamped (rule 7). */
export const oldestKept = (now: Date): Date =>
  new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth() - RETENTION_MONTHS,
      now.getUTCDate(),
      now.getUTCHours(),
      now.getUTCMinutes(),
      now.getUTCSeconds(),
      now.getUTCMilliseconds(),
    ),
  );

/** The client time, or the request time when it is in the future or past retention (rule 7). */
export const clampOccurredAt = (occurredAt: string, now: Date): Date => {
  const at = new Date(occurredAt);
  return at > now || at < oldestKept(now) ? now : at;
};

/**
 * Removes the keys the schema does not name (rule 6), then validates. A closed schema
 * (`strictObject`) would refuse unknown keys; the API strips them instead.
 */
const stripped = (schema: z.ZodType): z.ZodType => {
  const object = schema as unknown as { strip?: () => z.ZodType };
  return typeof object.strip === 'function' ? object.strip() : schema;
};

/**
 * Rules 4 to 6 and the in-batch part of rule 8. A name passes only when it is registered, sent by
 * a client surface (`mobile`, `web_app`) and stored by the API (`destinations` has `api`): a client
 * cannot post a website, `counted` or server event. A deprecated name is still accepted
 * (GAP-MOD18-16: no expiry exists until the first deprecation).
 */
/** The catalogue as the screening reads it; the real one unless a test supplies another. */
export interface CatalogueLookup {
  isEventName(name: string): name is EventName;
  eventEntry(name: EventName): CatalogueEntry;
}

const CATALOGUE: CatalogueLookup = { isEventName, eventEntry };

export const screenEvents = (
  events: readonly EventIn[],
  now: Date,
  catalogue: CatalogueLookup = CATALOGUE,
): Screening => {
  const kept: ScreenedEvent[] = [];
  const dropped: DropReason[] = [];
  const seen = new Set<string>();
  for (const event of events) {
    if (seen.has(event.id)) {
      dropped.push('duplicate');
      continue;
    }
    seen.add(event.id);
    if (!catalogue.isEventName(event.name)) {
      dropped.push('unknown_name');
      continue;
    }
    const entry = catalogue.eventEntry(event.name);
    const client = entry.surface === 'mobile' || entry.surface === 'web_app';
    if (!client || !entry.destinations.includes('api')) {
      dropped.push('not_client_event');
      continue;
    }
    const parsed = stripped(entry.properties).safeParse(event.properties ?? {});
    if (!parsed.success) {
      dropped.push('invalid_properties');
      continue;
    }
    kept.push({
      id: event.id,
      name: entry.name,
      screenCode: entry.screen_code,
      occurredAt: clampOccurredAt(event.occurred_at, now),
      sessionId: event.session_id ?? null,
      properties: parsed.data as Record<string, unknown>,
    });
  }
  return { kept, dropped };
};

/** Counts per reason, for the log line of rule 5. */
export const dropCounts = (dropped: readonly DropReason[]): Partial<Record<DropReason, number>> => {
  const counts: Partial<Record<DropReason, number>> = {};
  for (const reason of dropped) counts[reason] = (counts[reason] ?? 0) + 1;
  return counts;
};
