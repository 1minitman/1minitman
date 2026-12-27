import { createHash } from 'node:crypto';
import type { QuerySql } from '@1minitman/db';
import { errorLabel, type Logger } from '../platform/logger';
import { timeoutValue, type PublishTimeout } from '../platform/redis-timeouts';

/*
 * External alerts (P-1087, TRX-863; TRX-097: "alerts to an on-call e-mail alias and a team chat
 * webhook"; finding #1 of P-1082). About 22 places write `admin_notifications`, one row per admin;
 * this poll loop reads the table instead of wrapping them. Each pass:
 *
 * - for each channel set (e-mail, chat), reads the rows after that channel's own cursor (Redis
 *   `alerts:cursor:<channel>`, a keyset on `created_at` and `id`; on a channel's first pass it is set
 *   to now, so the backlog is never sent), up to `ALERT_SETTLE_MS` ago, so a row whose transaction
 *   commits a little after its `created_at` is not passed over. One channel failing never holds up
 *   another (review of #1054);
 * - groups them into one event per type and dedupe key (one row per admin is one event);
 * - sends each event of priority 1, and each of `ALERT_TYPES` whatever its priority;
 * - never sends a notification's title or body: only its type, priority, how many admins it
 *   reached, when, and the console link. A title can hold partial personal data (a phone's last
 *   digits) and member references do not leave our stack (coordinator, 26 Dec 2026);
 * - claims each event and channel in Redis before sending (`alerts:sent:<channel>:<event>`), so a
 *   retry or a second replica never sends one twice. A failed send drops its claim and counts an
 *   attempt (`alerts:attempts:<channel>:<event>`); the channel's cursor stops before it and it is
 *   tried again next pass, up to `ALERT_MAX_ATTEMPTS`. Then it is logged as abandoned, claimed, and
 *   passed, so a channel that never answers cannot pin its cursor for ever (review of #1054).
 */

/** Pause between passes. */
export const ALERT_POLL_INTERVAL_MS = 30_000;
/** Rows newer than this are left to the next pass (a row's `created_at` is its transaction's start). */
export const ALERT_SETTLE_MS = 30_000;
/** Rows read per pass, oldest first; the rest wait for the next pass. */
export const ALERT_BATCH = 500;
/** How long a sent claim is kept: longer than a send can stay unsent behind a failing one. */
export const ALERT_CLAIM_SECONDS = 7 * 24 * 3600;
/** A channel's cursor: `<created_at in µs>:<id>` of the last row it has settled. */
export const alertCursorKey = (channel: string) => `alerts:cursor:${channel}`;
/** Tries per event and channel before it is abandoned (logged, then passed). */
export const ALERT_MAX_ATTEMPTS = 5;
/** The id after every real one: a fresh cursor at an instant passes every row of that instant. */
const LAST_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';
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
  /** Microseconds since the epoch of its first row. */
  firstMicros: bigint;
  /** The index of its first row in the rows read: the channel's cursor stops before it if it fails. */
  firstIndex: number;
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
  /** The row's id: the keyset's second part. */
  id?: string;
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
  for (const [index, row] of rows.entries()) {
    const micros = BigInt(row.micros);
    const key = `${row.type}\u0000${row.dedupe_key ?? `@${row.micros}`}`;
    const event = events.get(key);
    if (event) {
      event.recipients += 1;
      event.priority = Math.min(event.priority, row.priority);
      if (micros < event.firstMicros) event.firstMicros = micros;
      if (index < event.firstIndex) event.firstIndex = index;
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
      firstIndex: index,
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
  /** The channels set; none, and nothing is read. */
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
  /** Events given up on a channel after `ALERT_MAX_ATTEMPTS` failed sends. */
  abandoned: number;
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

const attemptsKey = (channel: string, event: AlertEvent) =>
  `alerts:attempts:${channel}:${event.id}`;

const CURSOR = /^(\d{1,20}):([0-9a-f-]{36})$/;

/** One pass of the loop: each channel from its own cursor. */
export const deliverAlerts = async (deps: AlertDeps): Promise<AlertOutcome> => {
  const outcome: AlertOutcome = { started: false, events: 0, sent: 0, failed: 0, abandoned: 0 };
  if (deps.channels.length === 0) return outcome;
  const settleMs = deps.settleMs ?? ALERT_SETTLE_MS;
  const [bounds] = await deps.sql<{ now: string; upto: string }[]>`
    SELECT (extract(epoch FROM now()) * 1000000)::bigint::text AS now,
           (extract(epoch FROM now() - ${settleMs} * interval '1 millisecond') * 1000000)::bigint::text AS upto`;
  const upto = BigInt(bounds!.upto);
  const batch = deps.batchSize ?? ALERT_BATCH;
  const seen = new Set<string>();
  for (const channel of deps.channels) {
    const cursorKey = alertCursorKey(channel.name);
    const stored = await command(deps, 'GET', [cursorKey]);
    const parsed = typeof stored === 'string' ? CURSOR.exec(stored) : null;
    if (!parsed) {
      // This channel's first pass (or an unreadable cursor): from now on, never the backlog.
      await command(deps, 'SET', [cursorKey, `${bounds!.now}:${LAST_ID}`]);
      outcome.started = true;
      continue;
    }
    const [, cursorMicros = '0', cursorId = LAST_ID] = parsed;
    // Strictly before: rows of the cursor's own instant with a later id are still to read.
    if (upto < BigInt(cursorMicros)) continue;
    // Exact to the microsecond: the epoch plus whole microseconds, never a rounded float. Keyset on
    // (created_at, id), so a transaction's many rows (one instant) are read across passes in full.
    const rows = await deps.sql<(AlertRow & { id: string })[]>`
      SELECT id::text AS id, type, priority, link, dedupe_key,
             (extract(epoch FROM created_at) * 1000000)::bigint::text AS micros
        FROM admin_notifications
       WHERE (created_at, id) > ('epoch'::timestamptz + ${cursorMicros}::bigint * interval '1 microsecond',
                                 ${cursorId}::uuid)
         AND created_at <= 'epoch'::timestamptz + ${upto.toString()}::bigint * interval '1 microsecond'
         AND (priority = 1 OR type = ANY(${[...ALERT_TYPES]}::text[]))
       ORDER BY created_at, id
       LIMIT ${batch}`;
    if (rows.length === 0) continue;
    const events = groupAlerts(rows).filter(isExternal);
    let stopAt: number | null = null;
    for (const event of events) {
      seen.add(event.id);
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
        await channel.send(event, alertMessage(event, deps));
        outcome.sent += 1;
      } catch (error) {
        outcome.failed += 1;
        const attempts = Number(await command(deps, 'INCR', [attemptsKey(channel.name, event)]));
        await command(deps, 'EXPIRE', [
          attemptsKey(channel.name, event),
          String(ALERT_CLAIM_SECONDS),
        ]);
        if (attempts >= ALERT_MAX_ATTEMPTS) {
          // Given up: the claim stays, so it is never sent again, and the cursor may pass it.
          outcome.abandoned += 1;
          deps.logger.error('alert abandoned', {
            channel: channel.name,
            type: event.type,
            attempts,
            error: errorLabel(error),
          });
          continue;
        }
        await command(deps, 'DEL', [key]).catch(() => undefined);
        deps.logger.error('alert not sent', {
          channel: channel.name,
          type: event.type,
          attempts,
          error: errorLabel(error),
        });
        if (stopAt === null || event.firstIndex < stopAt) stopAt = event.firstIndex;
      }
    }
    // Past every row read, or to the last row before the oldest event still to retry. Rows read
    // again are kept from a second send by their claims.
    const settled = stopAt === null ? rows.length - 1 : stopAt - 1;
    if (settled >= 0) {
      const row = rows[settled]!;
      await command(deps, 'SET', [cursorKey, `${row.micros}:${row.id}`]);
    }
  }
  outcome.events = seen.size;
  return outcome;
};
