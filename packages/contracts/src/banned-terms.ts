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

/**
 * Any run of Unicode spaces, read as one ASCII space: `\s` (which already covers the no-break,
 * narrow no-break and other Unicode spaces) and the zero-width ones it leaves out.
 */
const SPACES = /[\s\u200b-\u200d\u2060]+/gu;

/**
 * The banned patterns a text matches, by source. Spaces of every kind count as one plain space,
 * so a no-break space between the words does not hide a term (the CI scan reads files, which
 * hold plain spaces).
 */
export const bannedTermsIn = (text: string): string[] => {
  const plain = text.replace(SPACES, ' ');
  return BANNED_TERM_PATTERNS.filter((pattern) => pattern.test(plain)).map(
    (pattern) => pattern.source,
  );
};
