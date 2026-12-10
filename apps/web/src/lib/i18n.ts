import { DEFAULT_LOCALE, translate, type MessageKey } from '@1minitman/i18n';

/**
 * Catalogue text for the web app. English until the language setting is built
 * (1MM-STD-17); the catalogue ships in the bundle, so it is there when the API is not.
 * `{name}` placeholders are filled from `values`. The catalogue has no plural rules yet
 * (GAP-STD17-01), so a counted message has `.one` and `.other` keys: see `counted`.
 */
export const t = (key: MessageKey, values?: Record<string, string | number>): string => {
  const message = translate(DEFAULT_LOCALE, key);
  if (!values) return message;
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    name in values ? String(values[name]) : placeholder,
  );
};

/** The `.one` or `.other` form of `base` for `count`, in English. */
export const counted = (
  base: string,
  count: number,
  values: Record<string, string | number> = {},
): string => t(`${base}.${count === 1 ? 'one' : 'other'}` as MessageKey, values);

export type { MessageKey };
