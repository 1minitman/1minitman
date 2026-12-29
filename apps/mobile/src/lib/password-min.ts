import { useConfig } from './config';
import { fillMessage } from './format';
import { useTranslate } from './i18n';
import { charCount, PasswordMinLengthSchema } from './sign-up/rules';

/**
 * The new-password minimum from `auth.password_min_length` (public config, P-0714), as E5 reads it
 * (GAP-MOD03-93); P-1189 (TRX-963) brings it to R3 and PM7 (GAP-MOD03-98). While the key is not
 * known the rule is not shown, nothing is checked here, and the API's `too_short` answers with the
 * generic wording.
 */
export const usePasswordMin = (label: string) => {
  const t = useTranslate();
  const min = useConfig('auth.password_min_length', PasswordMinLengthSchema, null);
  return {
    min,
    /** The rule line ("At least 8 characters"), or null while the minimum is not known. */
    rule: min === null ? null : fillMessage(t('auth.newPassword.ruleLength'), { count: min }),
    tooShort: (password: string) => min !== null && charCount(password) < min,
    /** What a too-short password says: with the number when known. */
    shortMessage:
      min === null
        ? t('error.validation')
        : fillMessage(t('error.field.too_short'), { label, min }),
  };
};
