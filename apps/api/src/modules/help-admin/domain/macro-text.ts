// A support macro's text (MOD-14-API-04, P-0572; ADM A27 "body (ICU with `{nickname}`)";
// coordinator, 15 Dec 2026, ruling 5): ICU message text whose only argument is `{nickname}`. No
// plural, select or other argument: the reply composer fills `{nickname}` alone.
//
// One pass over the text, no regular expression, so the time is linear in its length whatever it
// holds. ICU quoting is honoured: `''` is an apostrophe, and an apostrophe before `{` or `}` starts
// literal text up to the next lone apostrophe (or the end, as ICU reads an unclosed quote).

export const MACRO_PLACEHOLDER = 'nickname';

export interface MacroTextProblem {
  message: string;
  /** Zero-based index of the character at fault. */
  at: number;
}

const isSpace = (char: string | undefined) =>
  char === ' ' || char === '\t' || char === '\n' || char === '\r';

/** The first rule the text breaks, or null. */
export const macroTextProblem = (text: string): MacroTextProblem | null => {
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (char === "'") {
      const next = text[i + 1];
      if (next === "'") {
        i += 2;
        continue;
      }
      if (next !== '{' && next !== '}') {
        i += 1;
        continue;
      }
      // Quoted literal: up to the next apostrophe that is not a doubled one.
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === "'") {
          if (text[j + 1] === "'") {
            j += 2;
            continue;
          }
          break;
        }
        j += 1;
      }
      i = j + 1;
      continue;
    }
    if (char === '}') return { message: 'A closing brace with no opening one', at: i };
    if (char === '{') {
      let start = i + 1;
      let end = start;
      while (end < text.length && text[end] !== '}') {
        if (text[end] === '{') {
          return { message: `Only {${MACRO_PLACEHOLDER}} may be used`, at: i };
        }
        end += 1;
      }
      if (end >= text.length) return { message: 'An opening brace with no closing one', at: i };
      let stop = end;
      while (start < stop && isSpace(text[start])) start += 1;
      while (stop > start && isSpace(text[stop - 1])) stop -= 1;
      if (text.slice(start, stop) !== MACRO_PLACEHOLDER) {
        return { message: `Only {${MACRO_PLACEHOLDER}} may be used`, at: i };
      }
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return null;
};
