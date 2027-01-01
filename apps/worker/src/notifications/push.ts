import {
  IdSchema,
  PUSH_DATA_VERSION,
  PUSH_DEEP_LINK_PATTERN,
  PUSH_TARGET_KEYS,
  type PushData,
  type PushTarget,
} from '@1minitman/contracts';
import type { PushTicket } from '@1minitman/messaging';

// Pure rules of push delivery (MOD-11-WRK-02a; MOD-11 rules 7, 9, 12; TRX-191).

/** "HH:MM" or "HH:MM:SS" as minutes after midnight. */
const minutes = (time: string) => {
  const [hours = '0', mins = '0'] = time.split(':');
  return Number(hours) * 60 + Number(mins);
};

/**
 * Rule 7: is `local` inside the window from `start` to `end`? The window may cross midnight
 * (23:00–07:00); its start is inside, its end is not. A window that starts when it ends is empty
 * (the API refuses one, TRX-190 (4)).
 */
export const inQuietHours = (local: string, start: string, end: string): boolean => {
  const [now, from, to] = [minutes(local), minutes(start), minutes(end)];
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
};

export interface QuietSettings {
  enabled: boolean;
  start: string;
  end: string;
  /** The member's local time now, or null when no time zone is known for them. */
  localTime: string | null;
}

/**
 * Whether a push goes silently (rule 7; TRX-191 (3)): inside the member's quiet hours, unless the
 * template may bypass them (rule 8). With quiet hours on and no known time zone the push goes
 * silently: the safe side, since only the sound is lost.
 */
export const pushIsSilent = (quiet: QuietSettings, bypass: boolean): boolean => {
  if (bypass || !quiet.enabled) return false;
  if (quiet.localTime === null) return true;
  return inQuietHours(quiet.localTime, quiet.start, quiet.end);
};

/** The row's end from its tickets (TRX-191 (7)): sent when one device took it. */
export const ticketsOutcome = (
  tickets: readonly PushTicket[],
): { status: 'sent'; id: string } | { status: 'failed'; error: string } => {
  const ok = tickets.find((ticket) => ticket.status === 'ok');
  if (ok) return { status: 'sent', id: ok.id };
  const refused = tickets.find((ticket) => ticket.status === 'error');
  return { status: 'failed', error: refused ? `push_${refused.error}` : 'push_no_ticket' };
};

/**
 * The first app version that creates the Android notification channels (1MM-STD-18 section 2.2;
 * TRX-1175). A push names a channel the device has not created is never shown, so `channelId` is
 * sent only to a device whose recorded app version is at least this one; null sends it to none.
 * Set by P-1402 once the app build that creates the channels (P-1401) ships.
 */
export const ANDROID_CHANNELS_FROM_APP_VERSION: string | null = null;

/** "1.4.2" as numbers; null when any part is not a plain number. */
const versionParts = (version: string): number[] | null => {
  const parts = version.trim().split('.');
  return parts.every((part) => /^\d{1,9}$/.test(part)) ? parts.map(Number) : null;
};

/** Whether `version` is `from` or later, part by part; an unreadable version is not. */
export const appVersionAtLeast = (version: string, from: string): boolean => {
  const [have, need] = [versionParts(version), versionParts(from)];
  if (!have || !need) return false;
  for (let index = 0; index < Math.max(have.length, need.length); index += 1) {
    const [a, b] = [have[index] ?? 0, need[index] ?? 0];
    if (a !== b) return a > b;
  }
  return true;
};

/**
 * The Android channel of one push (TRX-1175): the category key, for an Android device whose app
 * creates the channels; otherwise none, and the device shows the push on its default channel.
 */
export const androidChannelFor = (
  device: { platform: string; appVersion: string | null },
  categoryKey: string,
  from: string | null = ANDROID_CHANNELS_FROM_APP_VERSION,
): string | undefined =>
  device.platform === 'android' &&
  from !== null &&
  device.appVersion !== null &&
  appVersionAtLeast(device.appVersion, from)
    ? categoryKey
    : undefined;

/** `PushDataSchema`'s bound on `collapse_key`; a longer key is left out of `data`. */
const COLLAPSE_KEY_MAX = 200;

export interface PushDataSource {
  id: string;
  templateCode: string | null;
  broadcastId: string | null;
  deepLink: string;
  collapseKey: string | null;
  params: Record<string, unknown>;
}

/**
 * A deep link the app may open: a screen code (STD-18 §7.2), else empty, so a broadcast's free
 * text never reaches a device as a link (P-1400 for the push; P-1416 for the inbox row).
 */
export const screenCodeOrEmpty = (deepLink: string): string =>
  deepLink.length <= 64 && PUSH_DEEP_LINK_PATTERN.test(deepLink) ? deepLink : '';

/**
 * The `data` of a push (1MM-STD-18 section 5.2; TRX-1175): ids and codes only. `target` takes
 * the ids named in `PUSH_TARGET_KEYS` from the row's params, and only values that are ids; no
 * other param ever leaves the server. A collapse key over the schema's bound stays on the server. A deep link that is not a screen code (a broadcast's free
 * text) goes empty, so a tap opens D16 (rule 4) and a push can never carry a URL.
 */
export const pushDataOf = (row: PushDataSource, silent: boolean): PushData => {
  const target: PushTarget = {};
  for (const key of PUSH_TARGET_KEYS) {
    const value = row.params[key];
    if (typeof value === 'string' && IdSchema.safeParse(value).success) target[key] = value;
  }
  return {
    v: PUSH_DATA_VERSION,
    notification_id: row.id,
    ...(row.templateCode ? { template: row.templateCode } : {}),
    ...(row.templateCode || !row.broadcastId ? {} : { broadcast_id: row.broadcastId }),
    deep_link: screenCodeOrEmpty(row.deepLink),
    target,
    ...(row.collapseKey && row.collapseKey.length <= COLLAPSE_KEY_MAX
      ? { collapse_key: row.collapseKey }
      : {}),
    silent,
  };
};
