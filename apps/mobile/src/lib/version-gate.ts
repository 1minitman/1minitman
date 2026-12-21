import type { ConfigBootstrap } from '@1minitman/contracts';
import { z } from 'zod';
import { defineKey, kv } from './storage/kv';

/**
 * OB1's logic (MOD-02-MOB-02, P-0719, TRX-499): which state the configuration asks for, the
 * device-kept snooze of a recommended update, the maintenance status link and the retry backoff.
 * The screens are in `components/ob1`; the start-up stops at a blocking state (`configStep`).
 */

export type Ob1State =
  | { kind: 'required'; update: ConfigBootstrap['update'] }
  | { kind: 'os_unsupported'; update: ConfigBootstrap['update'] }
  | { kind: 'maintenance'; maintenance: NonNullable<ConfigBootstrap['maintenance']> }
  | { kind: 'recommended'; update: ConfigBootstrap['update'] };

/**
 * What OB1 shows for an answer, or null. Required and an OS too old to update block; a
 * maintenance window blocks unless it is read-only (that one is a banner, `readOnlyOf`). A
 * recommended update is offered at launch only and never blocks.
 */
export const ob1StateOf = (config: ConfigBootstrap | null): Ob1State | null => {
  if (!config) return null;
  const { update, maintenance } = config;
  if (update.state === 'required') return { kind: 'required', update };
  if (update.state === 'os_unsupported') return { kind: 'os_unsupported', update };
  if (maintenance?.kind === 'maintenance' && !maintenance.read_only) {
    return { kind: 'maintenance', maintenance };
  }
  if (update.state === 'recommended') return { kind: 'recommended', update };
  return null;
};

/** The states nothing gets past. */
export const blocks = (state: Ob1State | null): boolean =>
  state !== null && state.kind !== 'recommended';

/** An active read-only window: the app works, writes are refused; a banner says so. */
export const readOnlyOf = (config: ConfigBootstrap | null) =>
  config?.maintenance?.kind === 'maintenance' && config.maintenance.read_only
    ? config.maintenance
    : null;

/** `app.recommended_update_snooze_days` when it is not set (its seeded value). */
export const DEFAULT_SNOOZE_DAYS = 3;

const SnoozeSchema = z.object({ latest: z.string(), until: z.number() }).nullable();

/** The snooze of a recommended update: public, so kept through sign-out (no member data). */
export const SNOOZE_KEY = defineKey('ob1.snooze.v1', SnoozeSchema, null, { keepOnSignOut: true });

/** Whether "Not now" still holds for this `latest`: a newer release is offered again. */
export const snoozed = (latest: string | null, now: number): boolean => {
  const kept = kv.get(SNOOZE_KEY);
  return kept !== null && kept.latest === (latest ?? '') && now < kept.until;
};

export const snooze = (latest: string | null, days: number, now: number) =>
  kv.set(SNOOZE_KEY, { latest: latest ?? '', until: now + days * 86_400_000 });

/**
 * The status page as OB1 shows it: its host always, and a link only for a well-formed https URL
 * (coordinator, 20 Dec 2026). Anything else is text, never opened.
 */
export const statusLinkOf = (url: string | null): { host: string; href: string | null } | null => {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' && parsed.host)
      return { host: parsed.host, href: parsed.href };
    return { host: parsed.host || url, href: null };
  } catch {
    return { host: url, href: null };
  }
};

/** Seconds to wait before the next maintenance check: 2, 4, 8, 16, 32, then every 60. */
export const retryDelayMs = (checks: number): number =>
  Math.min(60, 2 ** Math.min(checks + 1, 6)) * 1000;

/** "02:30 WAT": the end of a window in the reader's own time zone. */
export const windowTime = (iso: string, timeZone?: string) =>
  new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
    ...(timeZone ? { timeZone } : {}),
  }).format(new Date(iso));

/**
 * Thrown by the configuration step when OB1 must show a blocking state: the start-up stops there
 * (no session restore against an API that is in maintenance) and A0 shows OB1.
 */
export class StartGated extends Error {
  override readonly name = 'StartGated';
  constructor() {
    super('the start-up stops at OB1');
  }
}
