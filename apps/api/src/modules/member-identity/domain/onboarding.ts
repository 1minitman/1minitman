/**
 * The onboarding steps (MOD-03-API-03b; TRX-067, TRX-159, rules 19–21). `users.onboarding_step` is
 * the screen to show next. The e-mail path runs E3 (3), E5 (4), C1 (5), C2 (6), C3 (7), C4 (8),
 * C5 (9) and C6 (10); a Google or Apple account goes from 3 to 5, as it has no password step.
 * Steps 5–7 wait in `users.onboarding_draft` until C4 creates the profile.
 */
export const ONBOARDING_STEPS = {
  name: 3,
  password: 4,
  birth_date: 5,
  gender: 6,
  interested_in: 7,
  intention: 8,
} as const;

export type OnboardingStepName = keyof typeof ONBOARDING_STEPS;

/** The last step; `complete` needs it reached (C5 and C6 are task 4c). */
export const FINAL_ONBOARDING_STEP = 10;

export type SignupPath = 'email' | 'google' | 'apple';

/** Only the e-mail path sets a password during sign-up (rule 19). */
export const stepApplies = (step: OnboardingStepName, path: SignupPath): boolean =>
  step !== 'password' || path === 'email';

/** The screen after `step` on `path`. */
export const stepAfter = (step: OnboardingStepName, path: SignupPath): number => {
  const number = ONBOARDING_STEPS[step];
  return number === ONBOARDING_STEPS.name && path !== 'email'
    ? ONBOARDING_STEPS.birth_date
    : number + 1;
};

/** Age at sign-up: a legal constant, not tunable [TR §13.2]. */
export const MINIMUM_AGE = 18;

/** Matches the profiles CHECK `birth_date > DATE '1900-01-01'`. */
const EARLIEST_BIRTH_DATE = '1900-01-01';

/** A `YYYY-MM-DD` calendar date that exists. */
export const isCalendarDate = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
};

/** Whole years between a birth date and a day (both `YYYY-MM-DD`), as `age_years()` counts. */
export const ageOn = (birthDate: string, day: string): number => {
  const [by, bm, bd] = birthDate.split('-').map(Number) as [number, number, number];
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  return y - by - (m < bm || (m === bm && d < bd) ? 1 : 0);
};

/** Today in UTC, the day the profiles CHECK uses. */
export const utcDay = (at: Date): string => at.toISOString().slice(0, 10);

export type BirthDateVerdict = 'ok' | 'under_age' | 'out_of_range';

/** 18 or over on the day (rule 20); a date before 1900 or after today is out of range. */
export const judgeBirthDate = (birthDate: string, at: Date): BirthDateVerdict => {
  const today = utcDay(at);
  if (birthDate <= EARLIEST_BIRTH_DATE || birthDate > today) return 'out_of_range';
  return ageOn(birthDate, today) >= MINIMUM_AGE ? 'ok' : 'under_age';
};

/** Trimmed, inner runs of white space made one space. */
export const normaliseName = (value: string): string => value.trim().replace(/\s+/g, ' ');

const NICKNAME_MAX = 20;
const NICKNAME_MIN = 2;

/** The default nickname: the first name cut to 20 characters (rule 24, GAP-MOD03-53 (a)). */
export const defaultNickname = (firstName: string): string =>
  Array.from(normaliseName(firstName)).slice(0, NICKNAME_MAX).join('').trim();

/**
 * The `ck_profiles_nickname_contact` CHECK in code: five or more digits once spaces and hyphens
 * are removed, any `@`, a link or a common domain ending.
 */
export const nicknameHasContactDetails = (nickname: string): boolean =>
  /[0-9]{5,}/.test(nickname.replace(/[\s-]/g, '')) ||
  /(https?:\/\/|www\.|@|\.(com|ng|net|org)([^a-z]|$))/i.test(nickname);

export type NicknameProblem = 'too_short' | 'contact_details';

/** Why a nickname cannot be stored as it is, or null. */
export const nicknameProblem = (nickname: string): NicknameProblem | null => {
  if (Array.from(nickname).length < NICKNAME_MIN) return 'too_short';
  return nicknameHasContactDetails(nickname) ? 'contact_details' : null;
};
