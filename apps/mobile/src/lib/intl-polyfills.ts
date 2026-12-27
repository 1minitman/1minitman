/**
 * Plural rules for the engine that lacks them (P-1085, GAP-STD17-04). Hermes has no
 * `Intl.PluralRules`, so ICU plurals ("1 member", "2 members") would fail on a phone; the polyfill
 * is installed only when the engine has none (Jest and the web keep their own). Data for English
 * and French only: Naijá formats as Nigerian English (`en-NG`, STD-17 section 6), which English's
 * rules cover. The polyfill goes first, so the locale data is added to it.
 */
import '@formatjs/intl-pluralrules/polyfill.js';
import '@formatjs/intl-pluralrules/locale-data/en.js';
import '@formatjs/intl-pluralrules/locale-data/fr.js';
