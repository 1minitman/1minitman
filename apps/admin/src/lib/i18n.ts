import { DEFAULT_LOCALE, translate, type MessageKey } from '@1minitman/i18n';

/**
 * Console text. Stage A reads the catalogue bundled in `@1minitman/i18n`, in English only
 * (GAP-MOD00-03 covers delivery from the API). `{name}` placeholders are filled from `values`;
 * the catalogue has no plural rules yet (GAP-STD17-01), so messages are worded to need none.
 */
export const t = (key: MessageKey, values?: Record<string, string | number>): string => {
  const message = translate(DEFAULT_LOCALE, key);
  if (!values) return message;
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    name in values ? String(values[name]) : placeholder,
  );
};

export type { MessageKey };
