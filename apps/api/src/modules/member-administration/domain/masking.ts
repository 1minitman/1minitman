import {
  E164Schema,
  maskEmail,
  maskPhone,
  normalizePhoneInput,
  normalizeSingleLine,
} from '@1minitman/contracts';
import { isIP } from 'node:net';
import { z } from 'zod';

/*
 * The member PII masks (MOD-05 plan §4.3 rule 3, [ADM §1.3], [ADM A10]). Email, phone, birth date,
 * real name, device IP and consent IP / user agent are masked in every admin answer; only the
 * reveal endpoint returns them as stored. Pure, so every Member 360 tab masks the same way.
 *
 * Email and phone follow the plan's examples (`a***@g***.com`, `+234 *** *** 0123`) on top of the
 * contracts' list masks; age stands in for the birth date. The name, IP and user-agent forms are
 * PROVISIONAL: no source gives them (GAP-MOD05-07).
 */

const STARS = '***';

/**
 * `a***@g***.com`: the contracts' `maskEmail` (first character of the local part), then the
 * domain cut to its first character and its last label. A domain with no dot shows nothing of
 * itself; a value that is not an address is `***`.
 */
export const maskEmailOf = (value: string): string => {
  const listed = maskEmail(value);
  const at = listed.lastIndexOf('@');
  if (at < 0) return STARS;
  const local = listed.slice(0, at);
  const labels = listed.slice(at + 1).split('.');
  const first = [...(labels[0] ?? '')][0];
  const top = labels.length > 1 ? labels.at(-1) : undefined;
  if (!first || !top) return `${local}@${STARS}`;
  return `${local}@${first}${STARS}.${top}`;
};

/** National digits needed before the last four are shown; shorter numbers keep the list mask. */
const LAST_FOUR_FROM = 8;

/**
 * `+234 *** *** 0123`: the dial code (the caller's longest `countries.dial_code` the number starts
 * with, as for `maskPhone`), then the last four digits. Without a matching dial code `+***`
 * stands in for it. A short number falls back to the contracts' `maskPhone` (last two digits);
 * a value that is not E.164-shaped is `***`.
 */
export const maskPhoneOf = (value: string, dialCode?: string | null): string => {
  const listed = maskPhone(value, dialCode);
  if (listed === STARS) return STARS;
  const prefix = listed.slice(0, listed.indexOf(STARS));
  const national = value.trim().slice(prefix.length);
  if (national.length < LAST_FOUR_FROM) return listed;
  return `${prefix === '+' ? `+${STARS}` : prefix} ${STARS} ${STARS} ${national.slice(-4)}`;
};

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Age in whole years on `today` (UTC), shown instead of `profiles.birth_date`. A birthday on
 * 29 February counts from 1 March in other years. Null for no date or one that is not a calendar
 * date.
 */
export const ageOn = (birthDate: string | null | undefined, today: Date): number | null => {
  const match = birthDate ? ISO_DATE.exec(birthDate) : null;
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const born = new Date(Date.UTC(year, month - 1, day));
  if (born.getUTCMonth() !== month - 1 || born.getUTCDate() !== day) return null;
  const nowYear = today.getUTCFullYear();
  const nowMonth = today.getUTCMonth() + 1;
  const nowDay = today.getUTCDate();
  const hadBirthday = nowMonth > month || (nowMonth === month && nowDay >= day);
  const age = nowYear - year - (hadBirthday ? 0 : 1);
  return age < 0 ? null : age;
};

/** PROVISIONAL (GAP-MOD05-07): the first letter and `***`; no name is null. */
export const maskName = (name: string | null | undefined): string | null => {
  const text = name ? normalizeSingleLine(name) : '';
  const first = [...text][0];
  return first ? `${first}${STARS}` : null;
};

/** The eight groups of an IPv6 address, lower case, leading zeros dropped; null if malformed. */
const ipv6Groups = (ip: string): string[] | null => {
  const halves = ip.toLowerCase().split('::');
  if (halves.length > 2) return null;
  const split = (part: string | undefined) => (part ? part.split(':') : []);
  const head = split(halves[0]);
  const tail = split(halves[1]);
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  return groups.map((group) => group.replace(/^0+(?=.)/, ''));
};

/**
 * PROVISIONAL (GAP-MOD05-07). IPv4 keeps its first two octets (`102.89.*.*`); IPv6 its first three
 * groups (`2001:db8:0:*`); an IPv4-mapped IPv6 address is masked as IPv4. Anything else is `***`.
 */
export const maskIp = (ip: string | null | undefined): string | null => {
  if (ip === null || ip === undefined) return null;
  const text = ip.trim().replace(/\/(32|128)$/, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(text)?.[1];
  const address = mapped ?? text;
  const kind = isIP(address);
  if (kind === 4) {
    const [a, b] = address.split('.');
    return `${a}.${b}.*.*`;
  }
  if (kind === 6 && !address.includes('.')) {
    const groups = ipv6Groups(address);
    if (groups) return `${groups.slice(0, 3).join(':')}:*`;
  }
  return STARS;
};

// The same reading as the console's `apps/admin/src/lib/user-agent.ts`: names an admin would
// recognise, else unknown. Order matters: Edge and Opera also say "Chrome"; Chrome also says
// "Safari"; iPhone and iPad also say "Mac OS X"; Android also says "Linux".
const BROWSERS: [RegExp, string][] = [
  [/\bEdg(?:e|A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\bFirefox\/|\bFxiOS\//, 'Firefox'],
  [/\bChrome\/|\bCriOS\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
];
const SYSTEMS: [RegExp, string][] = [
  [/\biPhone\b/, 'iPhone'],
  [/\biPad\b/, 'iPad'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b|\bMacintosh\b/, 'macOS'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bLinux\b/, 'Linux'],
];

/**
 * PROVISIONAL (GAP-MOD05-07): the browser family and the system only (`Chrome on Android`), one
 * of them when only one is known, `Unknown` when neither is; never any part of the text itself.
 * No user agent is null.
 */
export const maskUserAgent = (userAgent: string | null | undefined): string | null => {
  if (!userAgent || !userAgent.trim()) return null;
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? 'Unknown';
};

/** A member's personal fields as stored. */
export interface MemberPii {
  email: string | null;
  /** `phone_numbers.e164`. */
  phone: string | null;
  /** The longest `countries.dial_code` the phone starts with, when the caller looked it up. */
  phoneDialCode?: string | null;
  /** `profiles.birth_date`, `YYYY-MM-DD`. */
  birthDate: string | null;
  firstName: string | null;
  lastName: string | null;
}

/** What every admin answer shows of those fields before a reveal. */
export interface MaskedMemberPii {
  email: string | null;
  phone: string | null;
  age: number | null;
  first_name: string | null;
  last_name: string | null;
}

/** The masked view of a member's personal fields (rule 3). */
export const maskedMember = (row: MemberPii, today: Date): MaskedMemberPii => ({
  email: row.email === null ? null : maskEmailOf(row.email),
  phone: row.phone === null ? null : maskPhoneOf(row.phone, row.phoneDialCode),
  age: ageOn(row.birthDate, today),
  first_name: maskName(row.firstName),
  last_name: maskName(row.lastName),
});

/** An exact identifier search of the directory (rule 4). */
export interface IdentifierQuery {
  kind: 'email' | 'phone';
  /** Normalised: the address lower-cased, the phone in E.164. */
  value: string;
}

const FullEmail = z.string().max(254).pipe(z.email());

/**
 * Rule 4: an email or phone search needs the whole value. A full address (lower-cased) or a full
 * E.164 number (spaces, dashes, dots and brackets removed) is an identifier; anything else,
 * including part of one, is null, and the directory then matches no member by email or phone.
 */
export const identifierQuery = (q: string): IdentifierQuery | null => {
  const text = normalizeSingleLine(q);
  if (text.includes('@')) {
    const email = text.toLowerCase();
    return FullEmail.safeParse(email).success ? { kind: 'email', value: email } : null;
  }
  const phone = normalizePhoneInput(text);
  return E164Schema.safeParse(phone).success ? { kind: 'phone', value: phone } : null;
};

/**
 * GAP-MOD05-18: a query that may be contact details, so it is never taken from a URL. Fails
 * closed like the console's `isContactIdentifier`: never a member id (whole or its last 8); else
 * any "@", a leading "+", nine digits in a row
 * anywhere (a number written without its "+", even after a word; no nickname holds five digits in a row,
 * `ck_profiles_nickname_contact`, and an id's last 8 is eight characters), or a full e-mail or
 * E.164 phone, even when it is only part of one. `POST /admin/v1/members/search` takes exactly
 * these; `GET /admin/v1/members?q=` refuses them.
 */
const MEMBER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_LAST8 = /^[0-9a-f]{8}$/i;

export const isContactShaped = (q: string): boolean => {
  const text = normalizeSingleLine(q).trim();
  // A member id, whole or its last 8, is checked first: an id of digits and dashes is never a
  // phone (coordinator, 20 Dec 2026).
  if (MEMBER_ID.test(text) || ID_LAST8.test(text)) return false;
  return (
    text.includes('@') ||
    text.startsWith('+') ||
    /\d{9}/.test(normalizePhoneInput(text)) ||
    identifierQuery(text) !== null
  );
};

/**
 * The query as the `member.search.identifier` audit row holds it (rule 4): an identifier masked
 * like the answers, anything else `***`. The search text itself is never written.
 */
export const maskedQuery = (q: string, dialCode?: string | null): string => {
  const identifier = identifierQuery(q);
  if (!identifier) return STARS;
  return identifier.kind === 'email'
    ? maskEmailOf(identifier.value)
    : maskPhoneOf(identifier.value, dialCode);
};
