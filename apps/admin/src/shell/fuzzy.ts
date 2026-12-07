/**
 * Fuzzy match for the command palette (admin spec A04): every character of the query must
 * appear in the title in order. A lower score is a better match; `undefined` is no match.
 * A match at the start of the title or of a word, and with fewer gaps, ranks higher.
 */
export const fuzzyScore = (query: string, title: string): number | undefined => {
  const needle = query.trim().toLowerCase().replace(/\s+/g, '');
  const text = title.toLowerCase();
  if (needle === '') return 0;

  let score = 0;
  let from = 0;
  let previous = -1;
  for (const character of needle) {
    const at = text.indexOf(character, from);
    if (at === -1) return undefined;
    const startsWord = at === 0 || /[\s&/-]/.test(text[at - 1] ?? '');
    // A gap costs its length; landing on a word start is free.
    if (previous !== -1 && at !== previous + 1) score += startsWord ? 1 : at - previous;
    if (previous === -1) score += startsWord ? (at === 0 ? 0 : 2) : 10 + at;
    previous = at;
    from = at + 1;
  }
  return score;
};

/** The items that match, best first; ties keep their given order. */
export const fuzzyFilter = <T>(
  query: string,
  items: readonly T[],
  title: (item: T) => string,
): T[] =>
  items
    .map((item, index) => ({ item, index, score: fuzzyScore(query, title(item)) }))
    .filter(
      (entry): entry is { item: T; index: number; score: number } => entry.score !== undefined,
    )
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((entry) => entry.item);
