import { createTranslator, DEFAULT_LOCALE } from '@1minitman/i18n';

/**
 * Catalogue text for the web app. English until the language setting is built
 * (1MM-STD-17); the catalogue ships in the bundle, so it is there when the API is not.
 */
export const t = createTranslator(DEFAULT_LOCALE);
