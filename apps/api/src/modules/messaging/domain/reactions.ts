// Chat reactions (MOD-08-API-07; P-0805, TRX-580; GAP-MOD08-09). `chat.reaction_set` holds the
// owner's list; while it is not set, a reaction is any single emoji, and never arbitrary text
// (coordinator, 21 Dec 2026). Groups keep their own set (0158).

const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const MODIFIER = /^\p{Emoji_Modifier}$/u;
const PRESENTATION = /^\p{Emoji_Presentation}$/u;
const ZWJ = 0x200d;
const VARIATION_EMOJI = 0xfe0f;
/** Emoji tag sequences (a subdivision flag such as England's): TAG SPACE to CANCEL TAG. */
const TAG_FIRST = 0xe0020;
const TAG_LAST = 0xe007f;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Regional indicator symbols A to Z: a pair of them is a country flag (🇳🇬). */
const INDICATOR_FIRST = 0x1f1e6;
const INDICATOR_LAST = 0x1f1ff;
/** COMBINING ENCLOSING KEYCAP: a digit, # or * before it is a keycap (1️⃣). */
const KEYCAP = 0x20e3;
const KEYCAP_BASES = '0123456789#*';

const isIndicator = (code: number) => code >= INDICATOR_FIRST && code <= INDICATOR_LAST;

/**
 * One emoji grapheme (coordinator, 21 and 22 Dec 2026):
 * - a flag: exactly two regional indicators (🇳🇬); a lone indicator is refused;
 * - a keycap: a digit, # or *, the optional emoji variation selector, and the enclosing keycap
 *   (1️⃣); a bare digit is refused;
 * - otherwise a single user-perceived character made only of pictographs, skin-tone modifiers,
 *   the emoji variation selector, zero-width joiners and tag characters, with a pictograph first:
 *   👍, ❤️, 👍🏽, 👨‍👩‍👧 and 🏴󠁧󠁢󠁥󠁮󠁧󠁿.
 * A text-presentation symbol needs the variation selector or a modifier (©️, not ©). Letters, digits
 * and two emoji side by side are refused. Code point by code point, with no
 * backtracking pattern.
 */
export const isSingleEmoji = (text: string): boolean => {
  const graphemes = [...segmenter.segment(text)];
  if (graphemes.length !== 1) return false;
  const points = [...text];
  const codes = points.map((point) => point.codePointAt(0)!);
  if (codes.length === 2 && codes.every(isIndicator)) return true;
  if (KEYCAP_BASES.includes(points[0]!)) {
    const rest = codes.slice(1);
    return (
      (rest.length === 1 && rest[0] === KEYCAP) ||
      (rest.length === 2 && rest[0] === VARIATION_EMOJI && rest[1] === KEYCAP)
    );
  }
  if (!PICTOGRAPHIC.test(points[0]!)) return false;
  // A text-presentation symbol (©, ™, ‼, ↔) is an emoji only with the variation selector or a
  // skin-tone modifier after it (#802's review): a bare © is text.
  if (
    !PRESENTATION.test(points[0]!) &&
    codes[1] !== VARIATION_EMOJI &&
    !(points[1] !== undefined && MODIFIER.test(points[1]))
  ) {
    return false;
  }
  return points.every((point) => {
    const code = point.codePointAt(0)!;
    return (
      PICTOGRAPHIC.test(point) ||
      MODIFIER.test(point) ||
      code === ZWJ ||
      code === VARIATION_EMOJI ||
      (code >= TAG_FIRST && code <= TAG_LAST)
    );
  });
};

/** The owner's list when it is set: a non-empty array of strings; else null (not set). */
export const reactionSetOf = (value: unknown): readonly string[] | null =>
  Array.isArray(value) && value.length > 0 && value.every((e) => typeof e === 'string')
    ? (value as string[])
    : null;

/** Whether `emoji` may be sent as a chat reaction under the key's current value. */
export const reactionAllowed = (emoji: string, setting: unknown): boolean => {
  const set = reactionSetOf(setting);
  return set ? set.includes(emoji) : isSingleEmoji(emoji);
};
