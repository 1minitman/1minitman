import { fillMessage } from './format';
import type { MessageKey } from '@1minitman/i18n';

/*
 * P-1004 (TRX-780): "20 minutes ago" without depending on `Intl.RelativeTimeFormat`, which the
 * app's JavaScript engine does not have on every device (Hermes on the iOS simulator: PM5 crashed
 * with "undefined cannot be used as a constructor"). The platform's own wording is used when the
 * engine has it; otherwise the app's English copy (the same words `Intl` gives in English), which
 * every locale without its own falls back to.
 */

export type RelativeUnit = 'minute' | 'hour' | 'day';

type Translate = (key: MessageKey) => string;

/** The engine's formatter for `locale`, or null when it has none (or none for that locale). */
const platformFormat = (locale: string): Intl.RelativeTimeFormat | null => {
  const Format = (Intl as { RelativeTimeFormat?: typeof Intl.RelativeTimeFormat })
    .RelativeTimeFormat;
  if (typeof Format !== 'function') return null;
  try {
    return new Format(locale, { numeric: 'auto' });
  } catch {
    return null;
  }
};

/** The app's own words for `count` units ago (count ≥ 1). */
const ownWords = (count: number, unit: RelativeUnit, t: Translate): string => {
  if (unit === 'minute') {
    return count === 1
      ? t('common.ago.minute.one')
      : fillMessage(t('common.ago.minute.other'), { count });
  }
  if (unit === 'hour') {
    return count === 1
      ? t('common.ago.hour.one')
      : fillMessage(t('common.ago.hour.other'), { count });
  }
  return count === 1 ? t('common.ago.day.one') : fillMessage(t('common.ago.day.other'), { count });
};

/** `count` units ago, in the app's language: the platform's wording if it has one, else ours. */
export const timeAgo = (
  count: number,
  unit: RelativeUnit,
  locale: string,
  t: Translate,
): string => {
  const format = platformFormat(locale);
  return format ? format.format(-count, unit) : ownWords(count, unit, t);
};
