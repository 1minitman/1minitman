import { createHash } from 'node:crypto';
import type { QuerySql } from '@1minitman/db';
import { errorLabel, type Logger } from '../platform/logger';
import { timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';

/*
 * External alerts (P-1087, TRX-863; TRX-097: "alerts to an on-call e-mail alias and a team chat
 * webhook"; finding #1 of P-1082). About 22 places write `admin_notifications`, one row per admin;
 * this poll loop reads the table instead of wrapping them. Each pass:
 *
 * - reads the rows created after the cursor (Redis `alerts:cursor`; on the first start it is set
 *   to now, so the backlog is never sent), up to `ALERT_SETTLE_MS` ago, so a row whose transaction
 *   commits a little after its `created_at` is not passed over;
 * - groups them into one event per type and dedupe key (one row per admin is one event);
 * - sends each event of priority 1, and each of `ALERT_TYPES` whatever its priority, on every
 *   channel set (e-mail, chat);
 * - never sends a notification's title or body: only its type, priority, how many admins it
 *   reached, when, and the console link. A title can hold partial personal data (a phone's last
 *   digits) and member references do not leave our stack (coordinator, 26 Dec 2026);
 * - claims each event and channel in Redis before sending (`alerts:sent:<channel>:<event>`), so a
 *   retry or a second replica never sends one twice; a failed send drops its claim, is logged by
 *   its label and is tried again next pass: the cursor stops before the oldest failed event.
 */

/** Pause between passes. */
export const ALERT_POLL_INTERVAL_MS = 30_000;
/** Rows newer than this are left to the next pass (a row's `created_at` is its transaction's start). */
export const ALERT_SETTLE_MS = 30_000;
/** Rows read per pass, oldest first; the rest wait for the next pass. */
export const ALERT_BATCH = 500;
/** How long a sent claim is kept: longer than a send can stay unsent behind a failing one. */
export const ALERT_CLAIM_SECONDS = 7 * 24 * 3600;
export const ALERT_CURSOR_KEY = 'alerts:cursor';
/** The console page every alert falls back to. */
export const ALERT_DEFAULT_LINK = '/notifications';
/**
 * Sent whatever their priority, beside every priority-1 notification: the ADR-0036 item 6 alerts
 * as built (the plan's allow-list; coordinator, 26 Dec 2026).
 */
export const ALERT_TYPES: readonly string[] = [
  'job.failed',
  'safety.escalation_unacknowledged',
  'safety.checkin_not_escalated',
];

/** The part of Bun's `RedisClient` the loop uses. */
export interface AlertRedis {
  send(command: string, args: string[]): Promise<unknown>;
}

/** One alert: the rows of one type and dedupe key. Never a title or a body. */
export interface AlertEvent {
  /** A digest of the type and dedupe key: the claim and the e-mail's idempotency key. */
  id: string;
  type: string;
  /** The highest priority among its rows (1 = high). */
  priority: number;
  /** How many admins it reached (rows). */
  recipients: number;
  /** When its first row was written (ISO 8601). */
  at: string;
  /** The console route (the row's own when it is a path, else `ALERT_DEFAULT_LINK`). */
  link: string;
  /** Microseconds since the epoch of its first row: where the cursor stops if it fails. */
  firstMicros: bigint;
}

export interface AlertChannel {
  /** `email` or `chat`: part of the claim key. */
  readonly name: string;
  send(event: AlertEvent, message: AlertMessage): Promise<void>;
}

export interface AlertMessage {
  subject: string;
  text: string;
}

/** A row as the pass reads it: no title, no body. */
export interface AlertRow {
  type: string;
  priority: number;
  link: string | null;
  dedupe_key: string | null;
  /** `created_at` in microseconds since the epoch, as text. */
  micros: string;
}

/** Whether an event leaves our stack: priority 1, or a type of the allow-list. */
export const isExternal = (event: Pick<AlertEvent, 'type' | 'priority'>): boolean =>
  event.priority === 1 || ALERT_TYPES.includes(event.type);

/** A console path, or the default: never another origin (`//host`) or a scheme. */
const consolePath = (link: string | null): string =>
  link && link.startsWith('/') && !link.startsWith('//') ? link : ALERT_DEFAULT_LINK;

const iso = (micros: bigint) => new Date(Number(micros / 1000n)).toISOString();

/** One event per type and dedupe key, ordered by their first row. A row without a key is its own. */
export const groupAlerts = (rows: readonly AlertRow[]): AlertEvent[] => {
  const events = new Map<string, AlertEvent>();
  for (const row of rows) {
    const micros = BigInt(row.micros);
    const key = `${row.type}\u0000${row.dedupe_key ?? `@${row.micros}`}`;
    const event = events.get(key);
    if (event) {
      event.recipients += 1;
      event.priority = Math.min(event.priority, row.priority);
      if (micros < event.firstMicros) event.firstMicros = micros;
      continue;
    }
    events.set(key, {
      id: createHash('sha256').update(key).digest('hex').slice(0, 32),
      type: row.type,
      priority: row.priority,
      recipients: 1,
      at: iso(micros),
      link: consolePath(row.link),
      firstMicros: micros,
    });
  }
  return [...events.values()]
    .map((event) => ({ ...event, at: iso(event.firstMicros) }))
    .sort((a, b) => (a.firstMicros < b.firstMicros ? -1 : a.firstMicros > b.firstMicros ? 1 : 0));
};

/** The words of an alert: what, how urgent, how many admins, when, and where to look. */
export const alertMessage = (
  event: AlertEvent,
  { appEnv, consoleOrigin }: { appEnv: string; consoleOrigin?: string | undefined },
): AlertMessage => {
  const where = `${consoleOrigin ?? ''}${event.link}`;
  return {
    subject: `[1minitman ${appEnv}] ${event.type} (priority ${event.priority})`,
    text: [
      `1minitman ${appEnv} alert: ${event.type}`,
      `Priority: ${event.priority} (1 is high)`,
      `Admins notified: ${event.recipients}`,
      `Raised at: ${event.at}`,
      `Open the console: ${where}`,
    ].join('\n'),
  };
};

export interface AlertDeps {
  sql: QuerySql;
  redis: AlertRedis;
  /** The channels set; none, and every event is passed over (the cursor still moves). */
  channels: readonly AlertChannel[];
  appEnv: string;
  consoleOrigin?: string | undefined;
  logger: Logger;
  /** Each Redis command's bound (`vendors.redis.publish_timeout_ms`). */
  redisTimeoutMs: PublishTimeout;
  settleMs?: number;
  batchSize?: number;
}

export interface AlertOutcome {
  /** The cursor was not set: it is now, and nothing was read. */
  started: boolean;
  events: number;
  sent: number;
  failed: number;
}

const command = async (
  deps: Pick<AlertDeps, 'redis' | 'redisTimeoutMs'>,
  name: string,
  args: string[],
): Promise<unknown> => {
  const ms = timeoutValue(deps.redisTimeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      deps.redis.send(name, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`redis ${name} timed out after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const claimKey = (channel: string, event: AlertEvent) => `alerts:sent:${channel}:${event.id}`;

/** One pass of the loop. */
export const deliverAlerts = async (deps: AlertDeps): Promise<AlertOutcome> => {
  const outcome: AlertOutcome = { started: false, events: 0, sent: 0, failed: 0 };
  const settleMs = deps.settleMs ?? ALERT_SETTLE_MS;
  const [bounds] = await deps.sql<{ now: string; upto: string }[]>`
    SELECT (extract(epoch FROM now()) * 1000000)::bigint::text AS now,
           (extract(epoch FROM now() - ${settleMs} * interval '1 millisecond') * 1000000)::bigint::text AS upto`;
  const stored = await command(deps, 'GET', [ALERT_CURSOR_KEY]);
  if (typeof stored !== 'string' || !/^\d{1,20}$/.test(stored)) {
    // The first start (or an unreadable cursor): from now on, never the backlog.
    await command(deps, 'SET', [ALERT_CURSOR_KEY, bounds!.now]);
    return { ...outcome, started: true };
  }
  const cursor = BigInt(stored);
  const upto = BigInt(bounds!.upto);
  if (upto <= cursor) return outcome;
  const batch = deps.batchSize ?? ALERT_BATCH;
  // Exact to the microsecond: the epoch plus whole microseconds, never a rounded float.
  const rows = await deps.sql<AlertRow[]>`
    SELECT type, priority, link, dedupe_key,
           (extract(epoch FROM created_at) * 1000000)::bigint::text AS micros
      FROM admin_notifications
     WHERE created_at > 'epoch'::timestamptz + ${cursor.toString()}::bigint * interval '1 microsecond'
       AND created_at <= 'epoch'::timestamptz + ${upto.toString()}::bigint * interval '1 microsecond'
       AND (priority = 1 OR type = ANY(${[...ALERT_TYPES]}::text[]))
     ORDER BY created_at, id
     LIMIT ${batch}`;
  const events = groupAlerts(rows).filter(isExternal);
  outcome.events = events.length;
  let oldestFailed: bigint | null = null;
  for (const event of events) {
    const message = alertMessage(event, deps);
    let failed = false;
    for (const channel of deps.channels) {
      const key = claimKey(channel.name, event);
      const claimed = await command(deps, 'SET', [
        key,
        '1',
        'NX',
        'EX',
        String(ALERT_CLAIM_SECONDS),
      ]);
      if (claimed === null || claimed === undefined) continue; // sent before, or by a replica
      try {
        await channel.send(event, message);
        outcome.sent += 1;
      } catch (error) {
        failed = true;
        outcome.failed += 1;
        await command(deps, 'DEL', [key]).catch(() => undefined);
        deps.logger.error('alert not sent', {
          channel: channel.name,
          type: event.type,
          error: errorLabel(error),
        });
      }
    }
    if (failed && (oldestFailed === null || event.firstMicros < oldestFailed)) {
      oldestFailed = event.firstMicros;
    }
  }
  // Up to the settle line when the batch was not full. A full batch stops just before its last
  // row's instant, so rows of that instant past the limit are read next pass (unless the whole
  // batch is one instant). Never past a failed event: the newest row older than it. Rows read
  // again are kept from a second send by their claims.
  const last = rows.length >= batch ? BigInt(rows.at(-1)!.micros) : null;
  let next = last === null ? upto : last - 1n > cursor ? last - 1n : last;
  if (oldestFailed !== null) {
    const before = rows.map((row) => BigInt(row.micros)).filter((m) => m < oldestFailed!);
    next = before.length > 0 ? before.reduce((a, b) => (a > b ? a : b)) : cursor;
  }
  if (next > cursor) await command(deps, 'SET', [ALERT_CURSOR_KEY, next.toString()]);
  return outcome;
};
