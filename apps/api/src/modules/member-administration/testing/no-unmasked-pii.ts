import { isIP } from 'node:net';

/*
 * Test support for MOD-05 rule 3 ("no unmasked PII in any snapshot", plan §8 MOD-05-API-01):
 * walks any JSON value and fails, naming the path, where a member's raw personal data shows. The
 * directory (MOD-05-API-02), Member 360 (API-03) and every later admin answer about a member run
 * their answers through it. Test code only: never imported by the API itself.
 */

/** The member's personal data as stored; a field left out is not searched for. */
export interface PiiSubject {
  email?: string | null;
  /** E.164, e.g. `+2348031234567`. */
  phone?: string | null;
  /** The phone's dial code, when known (`+234`); without it every 1–3 digit prefix is tried. */
  phoneDialCode?: string | null;
  /** `YYYY-MM-DD`. */
  birthDate?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Device, session or consent addresses of the member. */
  ips?: readonly (string | null | undefined)[];
}

interface Needle {
  kind: string;
  test: (value: string) => boolean;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The national forms of a phone: the digits after the dial code, and with the trunk 0. */
const nationalForms = (digits: string, dialCode?: string | null): string[] => {
  const dial = dialCode?.replace(/\D/g, '');
  const lengths = dial && digits.startsWith(dial) ? [dial.length] : [1, 2, 3];
  return lengths
    .map((length) => digits.slice(length))
    .filter((national) => national.length >= 6)
    .flatMap((national) => [national, `0${national}`]);
};

const needlesFor = (member: PiiSubject): Needle[] => {
  const needles: Needle[] = [];
  const email = member.email?.trim().toLowerCase();
  if (email) needles.push({ kind: 'email', test: (value) => value.toLowerCase().includes(email) });

  const digits = member.phone?.replace(/\D/g, '') ?? '';
  if (digits.length >= 6) {
    const forms = [digits, ...nationalForms(digits, member.phoneDialCode)];
    needles.push({
      kind: 'phone',
      // Digits only, so `+234 803 123 4567` and `0803-123-4567` are caught too.
      test: (value) => {
        const plain = value.replace(/[\s\-.()/]/g, '');
        return forms.some((form) => plain.includes(form));
      },
    });
  }

  const birth = member.birthDate?.trim();
  if (birth) needles.push({ kind: 'birth date', test: (value) => value.includes(birth) });

  for (const [kind, name] of [
    ['first name', member.firstName],
    ['last name', member.lastName],
  ] as const) {
    const text = name?.trim();
    if (!text || [...text].length <= 2) continue;
    const word = new RegExp(`(?<![\\p{L}\\p{N}])${escape(text)}(?![\\p{L}\\p{N}])`, 'iu');
    needles.push({ kind, test: (value) => word.test(value) });
  }

  for (const ip of member.ips ?? []) {
    const address = ip?.trim().replace(/\/(32|128)$/, '');
    if (!address || !isIP(address)) continue;
    const lower = address.toLowerCase();
    // An IPv4 address must not run on into more digits (10.0.0.1 is not inside 10.0.0.12).
    const pattern =
      isIP(address) === 4
        ? new RegExp(`(?<![\\d.])${escape(lower)}(?![\\d])`)
        : new RegExp(escape(lower));
    needles.push({ kind: 'ip', test: (value) => pattern.test(value.toLowerCase()) });
  }
  return needles;
};

const keyPath = (path: string, key: string) =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

/** Every `path: kind` where `json` shows the member's raw personal data; empty when none. */
export const findUnmaskedPii = (json: unknown, member: PiiSubject): string[] => {
  const needles = needlesFor(member);
  const found: string[] = [];
  const walk = (value: unknown, path: string) => {
    if (typeof value === 'string') {
      for (const needle of needles) if (needle.test(value)) found.push(`${path}: ${needle.kind}`);
    } else if (typeof value === 'number' || typeof value === 'bigint') {
      walk(String(value), path);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => walk(item, `${path}[${index}]`));
    } else if (value instanceof Date) {
      walk(value.toISOString(), path);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) walk(item, keyPath(path, key));
    }
  };
  walk(json, '$');
  return found;
};

/**
 * Throws, listing each path and the kind found, when `json` holds the member's raw email
 * (case-insensitive), phone (E.164 or national, separators ignored), birth date (ISO), first or
 * last name as a whole word (when longer than two characters) or one of their IP addresses.
 */
export const assertNoUnmaskedPii = (json: unknown, member: PiiSubject): void => {
  const found = findUnmaskedPii(json, member);
  if (found.length > 0) throw new Error(`unmasked PII:\n${found.join('\n')}`);
};
