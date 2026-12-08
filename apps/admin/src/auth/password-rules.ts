import { countCharacters } from '@1minitman/ui-web';

/**
 * The live checklist under a new password (admin spec A02, rule 17). It is feedback only: the
 * API decides, and answers with a field code when a rule fails. The length comes from
 * `GET /me` (`settings.password_min_length`); the two "doesn't include" rules repeat the
 * API's own (`apps/api/.../domain/password-policy.ts`), which sends no value for them
 * (GAP-MOD01-22 (d)). The breached-list rule can only be checked by the API.
 */
export const BRAND_WORD = '1minit';
/** A shorter local part than this is not looked for: it would match almost anything. */
const MIN_LOCAL_PART_MATCH = 3;

export type RuleState = 'met' | 'not_met' | 'unchecked';
export interface PasswordRules {
  length: RuleState;
  email: RuleState;
  brand: RuleState;
  /** Known only after the API has answered. */
  breached: RuleState;
}

export const emailLocalPart = (email: string) => email.split('@')[0]?.toLowerCase() ?? '';

export const checkPassword = (
  raw: string,
  context: { email: string; minLength: number | null },
): Omit<PasswordRules, 'breached'> => {
  if (raw === '') return { length: 'unchecked', email: 'unchecked', brand: 'unchecked' };
  // NFC, as the API counts and hashes it.
  const password = raw.normalize('NFC');
  const lowered = password.toLowerCase();
  const local = emailLocalPart(context.email);
  const state = (met: boolean): RuleState => (met ? 'met' : 'not_met');
  return {
    // Without a length from the API the rule is left to the API (1MM-STD-21 principle 4).
    length:
      context.minLength === null
        ? 'unchecked'
        : state(countCharacters(password) >= context.minLength),
    email: state(countCharacters(local) < MIN_LOCAL_PART_MATCH || !lowered.includes(local)),
    brand: state(!lowered.includes(BRAND_WORD)),
  };
};

/** True when no rule the console can check is broken. */
export const rulesAllow = (rules: Omit<PasswordRules, 'breached'>) =>
  rules.length !== 'not_met' && rules.email === 'met' && rules.brand === 'met';

/**
 * 0 to 4 bars, as the board draws them: a guide to length and variety, not a rule. Zero while
 * any rule is unmet.
 */
export const strengthScore = (
  raw: string,
  context: { email: string; minLength: number | null },
): number => {
  if (!rulesAllow(checkPassword(raw, context))) return 0;
  const length = countCharacters(raw.normalize('NFC'));
  const long = context.minLength === null || length >= context.minLength ? 2 : 1;
  return Math.min(4, long + (length >= 16 ? 1 : 0) + (/[\s\P{L}]/u.test(raw) ? 1 : 0));
};
