import { ProblemError } from '../../../platform/errors';
import type { BreachCheck } from '../../../platform/passwords/breach';
import { hashPassword, normalisePassword } from '../../../platform/passwords/hash';
import { memberPasswordProblem } from '../domain/password-rule';
import type { CredentialConfig } from './credential-ports';

/**
 * A member's new password (MOD-03-API-01; rule 5, [TR §13.2], DEC-015): at least
 * `auth.password_min_length` characters, not on a breached-password list (k-anonymity range API),
 * hashed with Argon2id. Used at sign-up (E5), reset and change. A refusal is 422 `validation` with
 * the field code (`too_short`, `too_long`, `breached`) on `password`.
 */
export interface NewPasswordDeps {
  config: CredentialConfig;
  breach: BreachCheck;
}

/** English, for a developer; the app shows its own catalogue text for the code. */
const MESSAGES = {
  too_short: 'The password is shorter than the minimum length.',
  too_long: 'The password is longer than the maximum length.',
  breached: 'The password appears in a list of breached passwords.',
} as const;

const refuse = (code: keyof typeof MESSAGES) =>
  new ProblemError('validation', {
    errors: [{ path: 'password', code, message: MESSAGES[code] }],
  });

/** Checks the password and returns its Argon2id hash. */
export const checkNewPassword = async (deps: NewPasswordDeps, raw: string): Promise<string> => {
  const problem = memberPasswordProblem(raw, await deps.config.passwordMinLength());
  if (problem === 'too_short' || problem === 'too_long') throw refuse(problem);
  const password = normalisePassword(raw);
  if (await deps.breach.isBreached(password)) throw refuse('breached');
  return hashPassword(password);
};
