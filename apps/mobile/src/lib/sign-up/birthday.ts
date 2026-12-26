import { dateLocale } from '@/lib/format';

/**
 * C1 · Your birthday (MOD-03-MOB-05): what the three fields make, and the age the member will
 * appear as. The API decides the gate (`birth_date` under 18 on the day, UTC: 403
 * `age_gate_blocked`, the account deleted and the device paused for 30 days); the client counts
 * the same way so the confirm sheet and the API agree.
 */

/** Adults only: the confirm sheet sends an age below this to C1·X after the API refuses it. */
export const ADULT_AGE = 18;
/** The earliest year the fields take. */
export const EARLIEST_YEAR = 1900;

export interface BirthFields {
  day: string;
  month: string;
  year: string;
}

export interface Birth {
  /** `YYYY-MM-DD`, as `PATCH /v1/me/onboarding` takes it. */
  iso: string;
  year: number;
  month: number;
  day: number;
  /** Whole years on `today`, counted in UTC. */
  age: number;
}

/** A field's text: digits only, at most `max` of them (the boards' DD, MM and YYYY). */
export const digitsOnly = (value: string, max: number): string =>
  value.replace(/\D/g, '').slice(0, max);

const pad = (value: number, width: number) => String(value).padStart(width, '0');

/**
 * The date the fields name, or null while it is not a whole, real, past date: a four-digit year
 * from 1900, a month 1–12 and a day that exists in that month (no 31 April, 29 February only in
 * a leap year).
 */
export const parseBirth = (fields: BirthFields, today: Date): Birth | null => {
  if (!/^\d{1,2}$/.test(fields.day) || !/^\d{1,2}$/.test(fields.month)) return null;
  if (!/^\d{4}$/.test(fields.year)) return null;
  const day = Number(fields.day);
  const month = Number(fields.month);
  const year = Number(fields.year);
  if (year < EARLIEST_YEAR || month < 1 || month > 12 || day < 1) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  const nowYear = today.getUTCFullYear();
  const nowMonth = today.getUTCMonth() + 1;
  const nowDay = today.getUTCDate();
  if (date.getTime() > Date.UTC(nowYear, nowMonth - 1, nowDay)) return null;
  let age = nowYear - year;
  if (nowMonth < month || (nowMonth === month && nowDay < day)) age -= 1;
  return { iso: `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`, year, month, day, age };
};

/**
 * "14 March 1999": the confirm sheet's "Born …", in the member's locale. The app's `en` is
 * British English (day before month, as the C1 board writes it), not Intl's default en-US.
 */
export const birthLabel = (birth: Birth, locale: string): string =>
  new Intl.DateTimeFormat(dateLocale(locale), {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(birth.year, birth.month - 1, birth.day)));
