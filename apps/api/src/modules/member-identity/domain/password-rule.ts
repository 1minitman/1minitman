import type { FieldCode } from '@1minitman/contracts';

/**
 * The member password rule that needs no outside call (MOD-03 rule 5, [TR §13.2]; DEC-015: a
 * length minimum and the breached-password check only, no composition rule). The breached-list
 * check needs the range API; `checkNewPassword` runs it after this.
 */

/**
 * Upper bound on what is hashed, so one request cannot make Argon2id work on megabytes. No source
 * states a member maximum; this is the bound the admin rule uses (MOD-01 rule 17), applied as an
 * engineering limit, not a product rule.
 */
export const MEMBER_PASSWORD_MAX_LENGTH = 128;

/** Characters as a person counts them: code points, not UTF-16 units. */
const lengthOf = (value: string) => [...value].length;

/**
 * The first rule the password breaks, as a field code (1MM-STD-13 §4.3), or null. The password is
 * measured in NFC, as the hash and the breached-list check see it.
 */
export const memberPasswordProblem = (raw: string, minLength: number): FieldCode | null => {
  const length = lengthOf(raw.normalize('NFC'));
  if (length < minLength) return 'too_short';
  if (length > MEMBER_PASSWORD_MAX_LENGTH) return 'too_long';
  return null;
};
