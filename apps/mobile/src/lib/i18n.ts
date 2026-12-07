import { createTranslator, DEFAULT_LOCALE, type MessageKey } from '@1minitman/i18n';

/**
 * The bundled catalogue, so that screens which must work with no network (A0, A0·E) always
 * have their words. English until the tab shell task wires the member's language
 * (MOD-00-MOB-04); screens call this hook, so that change is made here and nowhere else.
 */
const translate = createTranslator(DEFAULT_LOCALE);

export const useTranslate = (): ((key: MessageKey) => string) => translate;

/**
 * The message for a key that may be newer than this build's catalogue (an error code the API
 * added later): the wording of `fallback` is used instead, as 1MM-STD-13 section 5 rule 3 says.
 */
export const messageOr = (
  t: (key: MessageKey) => string,
  key: string,
  fallback: MessageKey,
): string => (t(key as MessageKey) as string | undefined) ?? t(fallback);
