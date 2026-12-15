import list from './banned-terms.json';

/*
 * The product terms that must never ship (MOD-15-API-03, P-0574; TRX-359; plan §4.3 rule 11):
 * one list for the publish validator and, once the owner switches it over (GAP-MOD15-22), for the
 * repo-wide `check:banned-terms` scan, whose patterns `banned-terms.test.ts` keeps equal to these.
 */

/** The banned patterns, compiled. */
export const BANNED_TERM_PATTERNS: readonly RegExp[] = list.patterns.map(
  (pattern) => new RegExp(pattern.source, pattern.flags),
);

/** The banned patterns a text matches, by source. */
export const bannedTermsIn = (text: string): string[] =>
  BANNED_TERM_PATTERNS.filter((pattern) => pattern.test(text)).map((pattern) => pattern.source);
