import type { FieldCode } from '@1minitman/contracts';

/**
 * The admin password rules that need no outside call (MOD-01 rule 17, [ADM A02], [TR §13.2]):
 * at least `admin.password_min_length` and at most 128 characters, and not containing the e-mail
 * local part or "1minit". The breached-list check and "not the current one" need the range API
 * and the stored hash; the use case runs them after this.
 */
export const ADMIN_PASSWORD_MAX_LENGTH = 128;

/** The word every password is refused for containing (rule 17). */
export const BRAND_WORD = '1minit';

/**
 * **Recommendation** (GAP-MOD01-15): a local part shorter than this is not matched, or a
 * two-letter address would refuse half of all passwords.
 */
export const MIN_LOCAL_PART_MATCH = 3;

export interface PasswordContext {
  /** `admin.password_min_length` (12 seeded, 12–128). */
  minLength: number;
  email: string;
}

/** Characters as a person counts them: code points, not UTF-16 units. */
const lengthOf = (value: string) => [...value].length;

/** The first rule the password breaks, as a field code (1MM-STD-13 §4.3), or null. */
export const passwordProblem = (raw: string, context: PasswordContext): FieldCode | null => {
  // NFC, as the hash and the breached-list check see it (GAP-MOD01-15 (i)).
  const password = raw.normalize('NFC');
  const length = lengthOf(password);
  if (length < context.minLength) return 'too_short';
  if (length > ADMIN_PASSWORD_MAX_LENGTH) return 'too_long';
  const lowered = password.toLowerCase();
  if (lowered.includes(BRAND_WORD)) return 'not_allowed';
  const local = context.email.split('@')[0]?.toLowerCase() ?? '';
  if (lengthOf(local) >= MIN_LOCAL_PART_MATCH && lowered.includes(local)) return 'not_allowed';
  return null;
};
