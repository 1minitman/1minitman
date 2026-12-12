import type { AdminLoginAttemptSchema } from '@1minitman/contracts';
import type { z } from 'zod';
import { t, type MessageKey } from './i18n';
import { readUserAgent } from './user-agent';

// The A03e sign-in log (MOD-01-ADM-followup-sign-in-log, P-0373): pure helpers for
// `GET /admin-login-attempts`. The API serves raw facts (codes, addresses, the User-Agent text);
// these turn them into words without guessing anything the row does not say.

export type LoginAttempt = z.infer<typeof AdminLoginAttemptSchema>;

/** The page size asked of the API (it takes 25, 50 or 100). */
export const SIGN_IN_LOG_PAGE_SIZE = 50;

/** The remote-config key that says how many bits make one network for the sign-in alerts. */
export const ALERT_PREFIX_KEY = 'admin.alerts.prefix';

/**
 * The seeded value of `admin.alerts.prefix` (migration 0014), used only when the admin may not
 * read remote config (`config.remote`) or the read fails (GAP-MOD01-67).
 */
export const DEFAULT_ALERT_PREFIX = { v4: 24, v6: 48 } as const;
export interface NetworkPrefix {
  v4: number;
  v6: number;
}

const whole = (value: unknown, max: number): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max ? value : null;

/**
 * `admin.alerts.prefix` as the API reads it (`alert-settings.ts`): `{v4, v6}`, 1–32 and 1–128;
 * anything else is not used, and the seeded value stands.
 */
export const readAlertPrefix = (value: unknown): NetworkPrefix => {
  const record =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const v4 = whole(record.v4, 32);
  const v6 = whole(record.v6, 128);
  return v4 && v6 ? { v4, v6 } : { ...DEFAULT_ALERT_PREFIX };
};

const ipv4Octets = (text: string): number[] | null => {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
};

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
const ipv6Groups = (text: string): number[] | null => {
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const read = (half: string) => (half === '' ? [] : half.split(':'));
  const head = read(halves[0] ?? '');
  const tail = halves.length === 2 ? read(halves[1] ?? '') : [];
  const parse = (group: string) => (/^[0-9a-f]{1,4}$/i.test(group) ? parseInt(group, 16) : NaN);
  const known = [...head, ...tail].map(parse);
  if (known.some(Number.isNaN)) return null;
  if (halves.length === 1) return known.length === 8 ? known : null;
  if (known.length > 7) return null;
  return [...head.map(parse), ...Array<number>(8 - known.length).fill(0), ...tail.map(parse)];
};

/** Groups as text, the longest run of two or more zero groups written "::" (RFC 5952). */
const ipv6Text = (groups: number[]) => {
  let best = { start: -1, length: 0 };
  for (let start = 0; start < groups.length;) {
    if (groups[start] !== 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < groups.length && groups[end] === 0) end += 1;
    if (end - start > best.length) best = { start, length: end - start };
    start = end;
  }
  const hex = groups.map((group) => group.toString(16));
  if (best.length < 2) return hex.join(':');
  const head = hex.slice(0, best.start).join(':');
  const tail = hex.slice(best.start + best.length).join(':');
  return `${head}::${tail}`;
};

/**
 * The network an address belongs to, as the alert rules count one ("102.89.34.0/24",
 * "2001:db8:1::/48"); an IPv4 address written as IPv6 ("::ffff:1.2.3.4") counts as IPv4.
 * Null when there is no address or it is not one.
 */
export const networkOf = (
  ip: string | null | undefined,
  prefix: NetworkPrefix = DEFAULT_ALERT_PREFIX,
): string | null => {
  const text = ip?.trim().replace(/%.*$/, '') ?? '';
  if (text === '') return null;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text)?.[1];
  const v4 = ipv4Octets(mapped ?? text);
  if (v4) {
    const bits = Math.min(prefix.v4, 32);
    const value = v4.reduce((sum, octet) => sum * 256 + octet, 0);
    const masked = bits === 0 ? 0 : value - (value % 2 ** (32 - bits));
    const octets = [24, 16, 8, 0].map((shift) => Math.floor(masked / 2 ** shift) % 256);
    return `${octets.join('.')}/${bits}`;
  }
  const v6 = ipv6Groups(text);
  if (!v6) return null;
  const bits = Math.min(prefix.v6, 128);
  const masked = v6.map((group, index) => {
    const kept = Math.max(0, Math.min(16, bits - index * 16));
    return kept === 0 ? 0 : group & (0xffff << (16 - kept)) & 0xffff;
  });
  return `${ipv6Text(masked)}/${bits}`;
};

/** City and country as a second line ("Lagos, NG"); empty when neither is known. */
export const placeOf = ({ ip_city, ip_country }: Pick<LoginAttempt, 'ip_city' | 'ip_country'>) =>
  [ip_city, ip_country].filter(Boolean).join(', ');

const MAX_UA = 40;

/**
 * A short name for the client: "Safari · iPhone" for a browser the console knows (the systems
 * are the sessions page's own names), the product of a tool ("curl" from "curl/8.4.0"), else the
 * text cut to 40 characters; "—" when there is none.
 */
export const browserLabel = (userAgent: string | null | undefined): string => {
  const text = userAgent?.trim() ?? '';
  if (text === '') return '—';
  const device = readUserAgent(text);
  if (device) return `${device.browser} · ${device.system}`;
  const product = /^([A-Za-z][\w.-]*)\/\S+/.exec(text)?.[1];
  if (product && product !== 'Mozilla') return product;
  return [...text].length > MAX_UA ? `${[...text].slice(0, MAX_UA - 1).join('')}…` : text;
};

const STEP: Record<LoginAttempt['step'], MessageKey> = {
  password: 'admin.sign_in_log.step_password',
  mfa: 'admin.sign_in_log.step_mfa',
  invite: 'admin.sign_in_log.step_invite',
};
export const stepText = (step: LoginAttempt['step']) => t(STEP[step]);

/**
 * The codes the API writes to `admin_login_attempts.failure_reason`
 * (`apps/api/src/modules/admin-access/application/sign-in.ts` and `factor-checks.ts`).
 */
const REASONS: Record<string, MessageKey> = {
  wrong_password: 'admin.sign_in_log.reason_wrong_password',
  unknown_email: 'admin.sign_in_log.reason_wrong_password',
  wrong_totp: 'admin.sign_in_log.reason_wrong_totp',
  wrong_recovery_code: 'admin.sign_in_log.reason_wrong_recovery_code',
  wrong_passkey: 'admin.sign_in_log.reason_wrong_passkey',
  passkey_sign_count: 'admin.sign_in_log.reason_passkey_sign_count',
  passkey_no_challenge: 'admin.sign_in_log.reason_took_too_long',
  pending_ended: 'admin.sign_in_log.reason_pending_ended',
  ip_not_allowed: 'admin.sign_in_log.reason_ip_not_allowed',
  locked: 'admin.sign_in_log.reason_locked',
  suspended: 'admin.admins.status_suspended',
  mfa_enrolment_required: 'admin.sign_in_log.reason_invite_not_accepted',
  no_factor: 'admin.sign_in_log.reason_no_factor',
  idle_setting_missing: 'admin.sign_in_log.reason_idle_setting_missing',
  field_encryption: 'admin.sign_in_log.reason_field_encryption',
  invite_invalid: 'admin.sign_in_log.reason_invite_invalid',
};

/**
 * Why an attempt failed, in words: `known` is false for a code the console has no words for,
 * which is shown as the API wrote it rather than guessed at. "—" when there is no reason.
 */
export const failureText = (
  reason: string | null | undefined,
): { text: string; known: boolean } => {
  if (!reason) return { text: '—', known: true };
  const key = REASONS[reason];
  return key ? { text: t(key), known: true } : { text: reason, known: false };
};

/**
 * Who tried (GAP-MOD01-66: the API sends no name): the name when the console knows it, else
 * "An admin"; with no admin, "Unknown email" when the e-mail matched nobody, else "Unknown admin"
 * (the attempt was refused before the account was looked up, or the admin has been deleted).
 */
export const whoText = (
  attempt: Pick<LoginAttempt, 'admin_id' | 'failure_reason'>,
  names: ReadonlyMap<string, string>,
): { name: string; known: boolean } => {
  if (attempt.admin_id === null) {
    return {
      name: t(
        attempt.failure_reason === 'unknown_email'
          ? 'admin.sign_in_log.unknown_email'
          : 'admin.sign_in_log.unknown_admin',
      ),
      known: false,
    };
  }
  const name = names.get(attempt.admin_id);
  return name ? { name, known: true } : { name: t('admin.audit.actor_admin'), known: false };
};
