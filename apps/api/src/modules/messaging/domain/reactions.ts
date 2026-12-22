// Chat reactions (MOD-08-API-07; P-0805, TRX-580; GAP-MOD08-09). `chat.reaction_set` holds the
// owner's list; while it is not set, a reaction is any single emoji, and never arbitrary text
// (coordinator, 21 Dec 2026). Groups keep their own set (0158).

const PICTOGRAPHIC = /^\p{Extended_Pictographic}$/u;
const MODIFIER = /^\p{Emoji_Modifier}$/u;
const ZWJ = 0x200d;
const VARIATION_EMOJI = 0xfe0f;
/** Emoji tag sequences (a subdivision flag such as England's): TAG SPACE to CANCEL TAG. */
const TAG_FIRST = 0xe0020;
const TAG_LAST = 0xe007f;

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * One emoji grapheme: a single user-perceived character made only of pictographs, skin-tone
 * modifiers, the emoji variation selector, zero-width joiners and tag characters, with a
 * pictograph first. That covers 👍, ❤️, 👍🏽, 👨‍👩‍👧 and 🏴󠁧󠁢󠁥󠁮󠁧󠁿; letters, digits, keycaps and two
 * emoji side by side are refused. Code point by code point, with no backtracking pattern.
 */
export const isSingleEmoji = (text: string): boolean => {
  const graphemes = [...segmenter.segment(text)];
  if (graphemes.length !== 1) return false;
  const points = [...text];
  if (!PICTOGRAPHIC.test(points[0]!)) return false;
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
