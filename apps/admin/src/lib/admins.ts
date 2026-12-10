import type {
  AdminUserDetailSchema,
  AdminUserRoleChipSchema,
  AdminUserSchema,
} from '@1minitman/contracts';
import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import type { z } from 'zod';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from './i18n';
import { scopeText, type Grant } from './rbac';

// The A08 reads (MOD-01-ADM-06a): pure helpers for the admins list and one admin's page. The
// filters, sorts and their bounds are the contract's (`AdminUserListQuerySchema`); nothing here
// writes.

export type AdminUser = z.infer<typeof AdminUserSchema>;
export type AdminDetail = z.infer<typeof AdminUserDetailSchema>;
export type RoleChip = z.infer<typeof AdminUserRoleChipSchema>;
export type AdminStatus = AdminUser['status'];

export const ADMIN_STATUSES = [
  'invited',
  'active',
  'suspended',
  'deactivated',
] as const satisfies readonly AdminStatus[];
export const ADMIN_SORTS = ['created_at:desc', 'display_name:asc'] as const;
export type AdminSort = (typeof ADMIN_SORTS)[number];
export const INACTIVE_DAYS = ['30', '60', '90'] as const;
export type InactiveDays = (typeof INACTIVE_DAYS)[number];

/** The contract's bounds on the filters typed as text. */
const ROLE_KEY = /^[a-z_]{3,40}$/;
const COUNTRY = /^[A-Z]{2}$/;
const Q_MAX = 254;

/** The list's URL: every filter and the sort, so a view can be shared. */
export interface AdminsSearch {
  sort?: 'display_name:asc';
  status?: AdminStatus;
  role?: string;
  country?: string;
  mfa_gap?: 'true' | 'false';
  inactive_days?: InactiveDays;
  q?: string;
}

const pick = <T extends string>(values: readonly T[], value: unknown): T | undefined =>
  values.find((item) => item === value);

/** `validateSearch` for `/access/admins`: anything the API would refuse is dropped. */
export const adminsSearch = (raw: Record<string, unknown>): AdminsSearch => {
  const out: AdminsSearch = {};
  if (raw.sort === 'display_name:asc') out.sort = 'display_name:asc';
  const status = pick(ADMIN_STATUSES, raw.status);
  if (status) out.status = status;
  if (typeof raw.role === 'string' && ROLE_KEY.test(raw.role)) out.role = raw.role;
  if (typeof raw.country === 'string' && COUNTRY.test(raw.country)) out.country = raw.country;
  // The router reads `?mfa_gap=true&inactive_days=60` typed by hand as a boolean and a number,
  // and its own links as quoted strings: both forms are taken, and kept as the API's text.
  const asText = (value: unknown) =>
    typeof value === 'boolean' || typeof value === 'number' ? String(value) : value;
  const gap = pick(['true', 'false'] as const, asText(raw.mfa_gap));
  if (gap) out.mfa_gap = gap;
  const days = pick(INACTIVE_DAYS, asText(raw.inactive_days));
  if (days) out.inactive_days = days;
  if (typeof raw.q === 'string') {
    const q = raw.q.trim();
    if (q.length >= 1 && q.length <= Q_MAX) out.q = q;
  }
  return out;
};

/** True when the search narrows the list (the sort alone does not). */
export const isFiltered = ({ sort: _sort, ...filters }: AdminsSearch) =>
  Object.values(filters).some((value) => value !== undefined);

/** A typed country code as the API takes it, or undefined when it is not two letters. */
export const countryCode = (value: string) => {
  const code = value.trim().toUpperCase();
  return COUNTRY.test(code) ? code : undefined;
};

/** The status as a badge: active green, suspended amber, invited dashed, deactivated muted. */
export const statusBadge = (
  status: AdminStatus,
): { tone: StatusTone; form: StatusForm; label: string } => {
  switch (status) {
    case 'active':
      return { tone: 'success', form: 'soft', label: t('admin.admins.status_active') };
    case 'suspended':
      return { tone: 'warning', form: 'soft', label: t('admin.admins.status_suspended') };
    case 'invited':
      return { tone: 'info', form: 'dashed', label: t('admin.admins.status_invited') };
    case 'deactivated':
      return { tone: 'neutral', form: 'outline', label: t('admin.admins.status_deactivated') };
  }
};

export const STATUS_LABEL: Record<AdminStatus, MessageKey> = {
  invited: 'admin.admins.status_invited',
  active: 'admin.admins.status_active',
  suspended: 'admin.admins.status_suspended',
  deactivated: 'admin.admins.status_deactivated',
};

/** An invited admin's invite: still open, or past its expiry. Null for anyone else. */
export const inviteState = (
  { status, invite_expires_at }: Pick<AdminUser, 'status' | 'invite_expires_at'>,
  now = Date.now(),
): 'pending' | 'expired' | null => {
  if (status !== 'invited' || !invite_expires_at) return null;
  return Date.parse(invite_expires_at) <= now ? 'expired' : 'pending';
};

/** The second factors in words: the gap first, then how many and which kinds. */
export const mfaText = ({ factors, kinds, gap }: AdminUser['mfa']) => {
  if (gap) return t('admin.admins.mfa_gap');
  const names = kinds.map(factorKind).join(', ');
  return t('admin.admins.mfa_count', { count: factors, kinds: names });
};

/** A factor's kind in words; one the catalogue does not know shows its own name. */
export const factorKind = (kind: string) =>
  kind === 'totp'
    ? t('admin.security.kind_app')
    : kind === 'webauthn'
      ? t('admin.security.kind_passkey')
      : kind;

/** A role's scope in words: the A05 wording, or the kind itself when the console has none. */
export const chipScope = (chip: Pick<RoleChip, 'scope_kind' | 'scope_value'>) =>
  (scopeText(chip as Pick<Grant, 'scope_kind' | 'scope_value'>) as string | undefined) ??
  [chip.scope_kind, chip.scope_value].filter(Boolean).join(': ');

/** A time, or "Never" when there is none. */
export const whenText = (iso: string | null) =>
  iso ? formatDayTime(iso) : t('admin.admins.never');

/** The admin's page tabs, in the spec's order (A08). */
export const ADMIN_TABS = ['profile', 'roles', 'sessions', 'activity', 'security'] as const;
export type AdminTab = (typeof ADMIN_TABS)[number];
export const adminTabSearch = (raw: Record<string, unknown>): { tab?: AdminTab } => {
  const tab = pick(ADMIN_TABS, raw.tab);
  return tab && tab !== 'profile' ? { tab } : {};
};

/** The Activity tab's window: the 30 days up to `now`. */
export const ACTIVITY_DAYS = 30;
export const activityRange = (now: Date) => ({
  from: new Date(now.getTime() - ACTIVITY_DAYS * 86_400_000),
  to: now,
});

/** One factor's state: revoked, or live. */
export const factorState = ({ revoked_at }: Pick<AdminDetail['factors'][number], 'revoked_at'>) =>
  revoked_at ? t('admin.admins.factor_revoked') : t('admin.admins.factor_live');

/** The sign-in lock in words: open, locked until a time, or locked until someone unlocks it. */
export const lockText = ({ locked, locked_until }: AdminDetail['lock']) => {
  if (!locked) return t('admin.admins.lock_open');
  return locked_until
    ? t('admin.admins.lock_until', { time: formatDayTime(locked_until) })
    : t('admin.admins.lock_held');
};

/** Any listed admin with no live second factor (the banner on the list). */
export const hasMfaGap = (admins: readonly Pick<AdminUser, 'mfa'>[]) =>
  admins.some((admin) => admin.mfa.gap);
