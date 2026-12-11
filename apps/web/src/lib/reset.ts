import { t } from './i18n';
import { problemMessage, type ApiProblem } from './problem';

/**
 * The password-reset rules of the web app that need no page (MOD-03-WEB-01b): R1 to R4 from the
 * mobile boards (GAP-MOD03-84). The only password rules are the minimum length, from the public
 * config key `auth.password_min_length`, and the API's breached-password check (DEC-015). R3's
 * "Letters and numbers" rule and its strength meter are left out (GAP-MOD03-85).
 */

/** The minimum length from the config, or undefined when the config did not give one. */
export const passwordMinLength = (settings: Readonly<Record<string, unknown>>) => {
  const value = settings['auth.password_min_length'];
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
};

/** Characters as a person counts them, as the API does: code points in NFC. */
export const passwordLength = (value: string) => [...value.normalize('NFC')].length;

export const isLongEnough = (value: string, min: number | undefined) =>
  min === undefined ? value.length > 0 : passwordLength(value) >= min;

/** The words for a refused new password: the field's own code first, then the problem. */
export const newPasswordMessage = (problem: ApiProblem, min: number | undefined) => {
  const field = problem.fields?.find(({ path }) => path === 'new_password');
  const label = t('auth.newPassword.label');
  if (field?.code === 'breached') return t('error.field.breached');
  if (field?.code === 'too_short' && min !== undefined)
    return t('error.field.too_short', { label, min });
  // The API names no maximum to clients, so a too-long password gets the general words.
  return problemMessage(problem);
};

/** Refusals that end the reset: the token is spent, expired or unknown, so R1 starts again. */
export const resetEnded = (problem: ApiProblem) =>
  problem.status === 401 || problem.reason === 'code_expired';
