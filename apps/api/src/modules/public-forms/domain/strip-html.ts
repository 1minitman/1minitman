// HTML is stripped from all website form text (MOD-14 plan rule 13; STD-11 THR-47). A tag is a
// `<` followed by a letter, `/` or `!` (an element, a closing tag, a comment or doctype), up to the
// next `>`. Two linear scans, no regular expression (a body is up to 64 KiB on an open route):
//   1. each tag goes, using the position of the next `>` worked out once from the right;
//   2. any run of `<` still standing before a letter, `/` or `!` goes too, so removing a nested tag
//      (`<<b>script>`) cannot leave a tag behind.
// Other `<` (as in "2 < 3") stay as text.

const startsTag = (char: string | undefined): boolean => {
  if (char === undefined) return false;
  const code = char.charCodeAt(0);
  return char === '/' || char === '!' || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};

/** Step 1: `text` without its tags. */
const dropTags = (text: string): string => {
  const nextGt = new Int32Array(text.length + 1);
  nextGt[text.length] = -1;
  for (let i = text.length - 1; i >= 0; i -= 1) nextGt[i] = text[i] === '>' ? i : nextGt[i + 1]!;
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const end = text[i] === '<' && startsTag(text[i + 1]) ? nextGt[i + 1]! : -1;
    if (end >= 0) {
      i = end + 1;
    } else {
      out.push(text[i]!);
      i += 1;
    }
  }
  return out.join('');
};

/** Step 2: every run of `<` that would open a tag, dropped. */
const dropOpeners = (text: string): string => {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '<') {
      out.push(text[i]!);
      i += 1;
      continue;
    }
    let j = i;
    while (text[j] === '<') j += 1;
    if (!startsTag(text[j])) out.push(text.slice(i, j));
    i = j;
  }
  return out.join('');
};

/** `text` without its tags, and with no `<` left that could open one. */
export const stripHtml = (text: string): string => dropOpeners(dropTags(text));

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
