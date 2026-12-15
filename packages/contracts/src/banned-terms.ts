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

/** Any run of Unicode spaces (a no-break space among them), read as one ASCII space. */
const SPACES = /[\s\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]+/gu;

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
