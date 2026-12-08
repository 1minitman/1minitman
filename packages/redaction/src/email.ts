import { REDACTED } from './keys';

/**
 * E-mail addresses in free text, in one pass.
 *
 * The rule is the pattern `local@domain.tld`, where local and domain are runs of characters that
 * are not delimiters (white space, `@`, quotes, brackets, `,`, `;`, `:`) and the address ends in a
 * dot and two or more letters. In a client report the sign may also be percent-encoded (`%40`).
 *
 * Written as one regular expression and tried from every character, that pattern costs the square
 * of the length on a long unbroken token: every start reads to the end of the token before it
 * fails, and so does every `%40` inside it. This scanner gives the same result and reads each run
 * once. It rests on three facts about the pattern:
 *
 * 1. If an address can start inside a run, it can start at the beginning of that run, and the
 *    first match is the one that does. So only the start of a run is tried, and after a match the
 *    place where it ended.
 * 2. `@` is a delimiter, so `local@domain` is a whole run, the sign, and the start of the next
 *    run. `%40` is not, so `local%40domain` lies inside one run. The pattern prefers the first.
 * 3. The domain is greedy: the address ends after the last dot in the run that is followed by two
 *    letters, and after all the letters that follow it.
 */
const RUN = String.raw`[^\s@"'<>(),;:]+`;

/** Where the address ends in `run`, given that its domain starts at `from`; -1 when it cannot. */
const addressEnd = (run: string, from: number): number => {
  // The domain needs one character before its last dot.
  const ending = /\.[A-Za-z]{2,}/g;
  ending.lastIndex = from + 1;
  let end = -1;
  for (let match = ending.exec(run); match; match = ending.exec(run)) {
    end = match.index + match[0].length;
  }
  return end;
};

const emailScrubber =
  (encoded: boolean) =>
  (text: string): string => {
    // Nothing to find without the sign itself: the common case, and free.
    if (!text.includes('@') && !(encoded && text.includes('%40'))) return text;
    const nextRun = new RegExp(RUN, 'g');
    const runHere = new RegExp(RUN, 'y');
    let out = '';
    let copied = 0;
    let position = 0;
    for (;;) {
      nextRun.lastIndex = position;
      const local = nextRun.exec(text);
      if (!local) break;
      const start = local.index;
      const afterRun = start + local[0].length;
      let end = -1;
      if (text[afterRun] === '@') {
        runHere.lastIndex = afterRun + 1;
        const domain = runHere.exec(text);
        if (domain) {
          const within = addressEnd(domain[0], 0);
          if (within >= 0) end = afterRun + 1 + within;
        }
      }
      if (end < 0 && encoded) {
        // The local part needs one character before the sign.
        const sign = local[0].indexOf('%40', 1);
        if (sign >= 0) {
          const within = addressEnd(local[0], sign + 3);
          if (within >= 0) end = start + within;
        }
      }
      if (end < 0) {
        position = afterRun;
      } else {
        out += text.slice(copied, start) + REDACTED;
        copied = end;
        position = end;
      }
    }
    return out + text.slice(copied);
  };

/** `name@host.tld`, as the server logger scrubs it. */
export const scrubEmails = emailScrubber(false);

/** The same, and the percent-encoded form (`name%40host.tld`) found in addresses and queries. */
export const scrubEmailsAndEncoded = emailScrubber(true);
