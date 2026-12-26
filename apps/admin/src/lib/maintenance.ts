import {
  AdminMaintenanceCreateSchema,
  type AdminI18nStringSchema,
  type AdminMaintenanceSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from './i18n';
import { LIMITS } from './rbac';

// The A31e maintenance windows and the console's "Maintenance live" banner (MOD-02-ADM-01c):
// pure helpers. Scheduling a window is a request a second admin approves; the window exists
// only once approved (TRX-028), so one waiting is read from its approval request. Ending a window
// needs no approval. A window has no name: the list shows its kind and message key
// (GAP-MOD02-55).

export type MaintenanceWindow = z.infer<typeof AdminMaintenanceSchema>;
export type MaintenanceBody = z.output<typeof AdminMaintenanceCreateSchema>;
export type I18nRow = z.infer<typeof AdminI18nStringSchema>;

export const KINDS = [
  'maintenance',
  'required_update',
  'recommended_update',
  'offline_banner',
] as const;
export type Kind = (typeof KINDS)[number];
export const WHERE = ['ios', 'android', 'web'] as const;
export type Where = (typeof WHERE)[number];
export const LOCALES = ['en', 'pcm', 'fr'] as const;
export type Locale = (typeof LOCALES)[number];

const KIND_LABEL: Record<Kind, MessageKey> = {
  maintenance: 'admin.maintenance.kind_maintenance',
  required_update: 'admin.maintenance.kind_required_update',
  recommended_update: 'admin.maintenance.kind_recommended_update',
  offline_banner: 'admin.maintenance.kind_offline_banner',
};
const WHERE_LABEL: Record<Where, MessageKey> = {
  ios: 'admin.flags.platform_ios',
  android: 'admin.flags.platform_android',
  web: 'admin.maintenance.where_web',
};

export const kindLabel = (kind: Kind) => t(KIND_LABEL[kind]);
export const whereLabel = (where: Where) => t(WHERE_LABEL[where]);

/** "iOS, Android, Website", in the board's order whatever order they were stored in. */
export const whereText = (platforms: readonly Where[]) =>
  WHERE.filter((where) => platforms.includes(where))
    .map(whereLabel)
    .join(', ');

/** The "What" column: the kind, read-only when it is, and the message key (GAP-MOD02-55). */
export const whatText = (window: Pick<MaintenanceWindow, 'kind' | 'read_only'>) =>
  window.read_only
    ? t('admin.maintenance.what_read_only', { kind: kindLabel(window.kind) })
    : kindLabel(window.kind);

export type WindowState = 'live' | 'scheduled' | 'ended' | 'ended_early';

/**
 * Where a window stands now: ended early once cancelled before its end; live when the API says
 * it is active (rule 11); scheduled before it starts; otherwise ended.
 */
export const windowState = (window: MaintenanceWindow, now = Date.now()): WindowState => {
  if (window.cancelled_at) {
    const ends = window.ends_at ? Date.parse(window.ends_at) : Number.POSITIVE_INFINITY;
    return Date.parse(window.cancelled_at) < ends ? 'ended_early' : 'ended';
  }
  if (window.is_active) return 'live';
  if (Date.parse(window.starts_at) > now) return 'scheduled';
  return 'ended';
};

/** The words of the state; "Ended early" carries the time it was ended. */
export const stateText = (window: MaintenanceWindow, now = Date.now()) => {
  const state = windowState(window, now);
  switch (state) {
    case 'live':
      return t('admin.maintenance.state_live');
    case 'scheduled':
      return t('admin.maintenance.state_scheduled');
    case 'ended_early':
      return t('admin.maintenance.state_ended_early', {
        time: formatDayTime(window.cancelled_at ?? ''),
      });
    case 'ended':
      return t('admin.maintenance.state_ended');
  }
};

/** "21:00 to 21:30", or the start alone for a window with no end. */
export const whenText = (window: Pick<MaintenanceWindow, 'starts_at' | 'ends_at'>) =>
  window.ends_at
    ? t('admin.maintenance.when_range', {
        start: formatDayTime(window.starts_at),
        end: formatDayTime(window.ends_at),
      })
    : t('admin.maintenance.when_open', { start: formatDayTime(window.starts_at) });

/** Windows still to be ended: live, or not started yet. Live first, then by start. */
export const openWindows = (windows: readonly MaintenanceWindow[], now = Date.now()) =>
  windows
    .filter((window) => {
      const state = windowState(window, now);
      return state === 'live' || state === 'scheduled';
    })
    .sort(
      (a, b) => Number(b.is_active) - Number(a.is_active) || a.starts_at.localeCompare(b.starts_at),
    );

/** The live window the header banner names (GAP-MOD02-57), if any. */
export const liveWindow = (windows: readonly MaintenanceWindow[]) =>
  windows.find((window) => window.is_active && !window.cancelled_at);

/** "Maintenance live on the website until 21:30 · read-only mode" (the A31e header). */
export const bannerText = (
  window: Pick<MaintenanceWindow, 'platforms' | 'ends_at' | 'read_only'>,
) => {
  const where = whereText(window.platforms);
  const base = window.ends_at
    ? t('admin.maintenance.banner_until', { where, time: formatDayTime(window.ends_at) })
    : t('admin.maintenance.banner_open', { where });
  return window.read_only ? t('admin.maintenance.banner_read_only', { text: base }) : base;
};

/**
 * The banner's text in each locale, from the catalogue rows of its key (GAP-MOD02-56): a locale
 * is ready when its row is published. Missing locales fall back to English, as members see.
 */
export const bannerTexts = (rows: readonly I18nRow[]) => {
  const english = rows.find((row) => row.locale === 'en')?.value;
  return LOCALES.map((locale) => {
    const row = rows.find((item) => item.locale === locale);
    return {
      locale,
      ready: row?.status === 'published',
      text: row?.value ?? english,
    };
  });
};

export interface MaintenanceDraft {
  kind: Kind;
  platforms: Where[];
  /** `datetime-local` text in the admin's own zone. */
  startsAt: string;
  endsAt: string;
  readOnly: boolean;
  messageKey: string;
  statusPageUrl: string;
  reason: string;
}

export const newMaintenanceDraft = (): MaintenanceDraft => ({
  kind: 'maintenance',
  platforms: ['ios', 'android', 'web'],
  startsAt: '',
  endsAt: '',
  readOnly: false,
  messageKey: '',
  statusPageUrl: '',
  reason: '',
});

export type MaintenanceField =
  'platforms' | 'starts_at' | 'ends_at' | 'message_key' | 'status_page_url' | 'reason';

const shape = AdminMaintenanceCreateSchema.shape;
const fits = <K extends keyof typeof shape>(field: K, value: unknown) =>
  shape[field].safeParse(value).success;

/** What to fix before the request is sent, in the order of the form. */
export const maintenanceErrors = (draft: MaintenanceDraft, now = Date.now()) => {
  const errors: { field: MaintenanceField; message: MessageKey }[] = [];
  if (draft.platforms.length === 0) {
    errors.push({ field: 'platforms', message: 'admin.maintenance.error_platforms' });
  }
  const starts = Date.parse(draft.startsAt);
  if (Number.isNaN(starts)) {
    errors.push({ field: 'starts_at', message: 'admin.maintenance.error_starts' });
  }
  if (draft.endsAt) {
    const ends = Date.parse(draft.endsAt);
    if (Number.isNaN(ends)) {
      errors.push({ field: 'ends_at', message: 'admin.maintenance.error_ends' });
    } else if (!Number.isNaN(starts) && ends <= starts) {
      errors.push({ field: 'ends_at', message: 'admin.maintenance.error_ends_order' });
    } else if (ends <= now) {
      // The API refuses a window that would already be over, when asked and when approved.
      errors.push({ field: 'ends_at', message: 'admin.maintenance.error_ends_past' });
    }
  }
  if (!fits('message_key', draft.messageKey.trim())) {
    errors.push({ field: 'message_key', message: 'admin.maintenance.error_message_key' });
  }
  const url = draft.statusPageUrl.trim();
  if (url && !fits('status_page_url', url)) {
    errors.push({ field: 'status_page_url', message: 'admin.maintenance.error_status_url' });
  }
  const reason = [...draft.reason.trim()].length;
  if (reason < LIMITS.reason.min || reason > LIMITS.reason.max) {
    errors.push({ field: 'reason', message: 'admin.builder.error_reason' });
  }
  return errors;
};

/** `POST /config/maintenance`: the window as asked; an empty end or link left out. */
export const maintenanceBody = (draft: MaintenanceDraft): MaintenanceBody => {
  const body: MaintenanceBody = {
    kind: draft.kind,
    platforms: WHERE.filter((where) => draft.platforms.includes(where)),
    starts_at: new Date(draft.startsAt).toISOString(),
    message_key: draft.messageKey.trim(),
    read_only: draft.readOnly,
    reason: draft.reason.trim(),
  };
  if (draft.endsAt) body.ends_at = new Date(draft.endsAt).toISOString();
  if (draft.statusPageUrl.trim()) body.status_page_url = draft.statusPageUrl.trim();
  return body;
};

/** A window waiting for approval, as its request carries it (GAP-MOD02-48's rule). */
export interface AskedWindow {
  kind: Kind;
  platforms: Where[];
  starts_at: string;
  ends_at?: string;
  read_only: boolean;
}

/** The window a request asks for, or undefined when its payload is not one. */
export const askedWindow = (after: Record<string, unknown>): AskedWindow | undefined => {
  const kind = KINDS.find((item) => item === after.kind);
  const platforms = Array.isArray(after.platforms)
    ? WHERE.filter((where) => (after.platforms as unknown[]).includes(where))
    : [];
  if (!kind || platforms.length === 0 || typeof after.starts_at !== 'string') return undefined;
  return {
    kind,
    platforms,
    starts_at: after.starts_at,
    ...(typeof after.ends_at === 'string' ? { ends_at: after.ends_at } : {}),
    read_only: after.read_only === true,
  };
};
