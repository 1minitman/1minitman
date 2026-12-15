// HTML is stripped from all website form text (MOD-14 plan rule 13; STD-11 THR-47). A tag is a
// `<` followed by a letter, `/` or `!` (an element, a closing tag, a comment or doctype), up to the
// next `>`; other `<` (as in "2 < 3") and a `<` with no `>` after it are kept as text. Linear: the
// character classes never backtrack.
const TAG = /<[a-zA-Z!/][^>]*>/g;

/**
 * `text` without its tags. Repeated until nothing changes, so a tag rebuilt by removing a nested one
 * (`<<b>script>`) goes too; each pass is linear and only shortens the text, so it ends.
 */
export const stripHtml = (text: string): string => {
  let current = text;
  for (;;) {
    const next = current.replace(TAG, '');
    if (next === current) return current;
    current = next;
  }
};

/** Every string in `value`, at any depth, without its tags; keys named in `keep` are left as sent. */
export const stripHtmlDeep = (value: unknown, keep: ReadonlySet<string> = new Set()): unknown => {
  if (typeof value === 'string') return stripHtml(value);
  if (Array.isArray(value)) return value.map((item) => stripHtmlDeep(item, keep));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, keep.has(k) ? v : stripHtmlDeep(v, keep)]),
    );
  }
  return value;
};
