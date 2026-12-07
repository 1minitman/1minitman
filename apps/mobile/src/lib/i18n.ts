import { createTranslator, DEFAULT_LOCALE, type MessageKey } from '@1minitman/i18n';

/**
 * The bundled catalogue, so that screens which must work with no network (A0, A0·E) always
 * have their words. English until the tab shell task wires the member's language
 * (MOD-00-MOB-04); screens call this hook, so that change is made here and nowhere else.
 */
const translate = createTranslator(DEFAULT_LOCALE);

export const useTranslate = (): ((key: MessageKey) => string) => translate;
