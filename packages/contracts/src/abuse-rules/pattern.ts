// MOD-09 rule 29 [ADM A17] (P-0482, TRX-275): the complexity check every `regex` abuse rule passes
// before it runs on member text, shared by the API (create, edit and every load of a rule) and the
// A17 console (the pattern field's error with its position).
//
// JavaScript cannot stop a regular expression once it runs, so the guard is static: the patterns
// that can backtrack without bound are refused before they are compiled. Refused: back-references,
// lookarounds, a quantified group that itself holds a quantifier (`(a+)+`) or an alternation
// (`(a|aa)*`), and patterns over `RULE_PATTERN_MAX_LENGTH` characters. What remains runs in time
// linear in the text for each starting position. The check is one pass over the pattern with a
// stack of open groups; it uses no regular expression of its own on the pattern.

export const RULE_PATTERN_MAX_LENGTH = 512;

export const RULE_PATTERN_REFUSALS = [
  'too_long',
  'backreference',
  'lookaround',
  'nested_quantifier',
  'quantified_alternation',
  'does_not_compile',
] as const;

export type RulePatternRefusal = (typeof RULE_PATTERN_REFUSALS)[number];

export type RulePatternCheck =
  | { ok: true }
  | {
      ok: false;
      reason: RulePatternRefusal;
      /** Zero-based index in the pattern where the refused construct starts. */
      position: number;
    };

interface OpenGroup {
  start: number;
  /** The group holds a quantified atom (directly or in a nested group). */
  quantified: boolean;
  /** The group holds a top-level `|`. */
  alternation: boolean;
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

/** Length of a `{n}`, `{n,}` or `{n,m}` quantifier starting at `i`, else 0. */
const braceQuantifierLength = (pattern: string, i: number): number => {
  if (pattern[i] !== '{') return 0;
  let j = i + 1;
  if (!isDigit(pattern[j])) return 0;
  while (isDigit(pattern[j])) j += 1;
  if (pattern[j] === ',') {
    j += 1;
    while (isDigit(pattern[j])) j += 1;
  }
  return pattern[j] === '}' ? j + 1 - i : 0;
};

/** Length of the quantifier at `i` (with a lazy `?`), else 0. */
const quantifierLength = (pattern: string, i: number): number => {
  const c = pattern[i];
  let length = c === '*' || c === '+' || c === '?' ? 1 : braceQuantifierLength(pattern, i);
  if (length > 0 && pattern[i + length] === '?') length += 1;
  return length;
};

const refuse = (reason: RulePatternRefusal, position: number): RulePatternCheck => ({
  ok: false,
  reason,
  position,
});

/**
 * Checks a `regex` rule's pattern (compiled case-insensitive with the `u` flag). A `keyword` rule
 * needs no check: its terms are escaped into a fixed pattern.
 */
export const checkRulePattern = (pattern: string): RulePatternCheck => {
  if (pattern.length > RULE_PATTERN_MAX_LENGTH) return refuse('too_long', RULE_PATTERN_MAX_LENGTH);
  const stack: OpenGroup[] = [{ start: 0, quantified: false, alternation: false }];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    const top = stack[stack.length - 1]!;
    let atomEnd = i + 1;
    if (c === '\\') {
      const next = pattern[i + 1];
      if ((isDigit(next) && next !== '0') || next === 'k') return refuse('backreference', i);
      atomEnd = i + 2;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j += 1;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      atomEnd = j + 1;
    } else if (c === '(') {
      if (pattern[i + 1] === '?') {
        const kind = pattern[i + 2];
        if (kind === '=' || kind === '!') return refuse('lookaround', i);
        if (kind === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          return refuse('lookaround', i);
        }
      }
      stack.push({ start: i, quantified: false, alternation: false });
      i += 1;
      continue;
    } else if (c === ')') {
      if (stack.length === 1) return refuse('does_not_compile', i);
      const group = stack.pop()!;
      const parent = stack[stack.length - 1]!;
      const q = quantifierLength(pattern, i + 1);
      if (q > 0) {
        if (group.quantified) return refuse('nested_quantifier', group.start);
        if (group.alternation) return refuse('quantified_alternation', group.start);
        parent.quantified = true;
        i += 1 + q;
      } else {
        if (group.quantified) parent.quantified = true;
        i += 1;
      }
      continue;
    } else if (c === '|') {
      top.alternation = true;
      i += 1;
      continue;
    }
    const q = quantifierLength(pattern, atomEnd);
    if (q > 0) top.quantified = true;
    i = atomEnd + q;
  }
  if (stack.length > 1) return refuse('does_not_compile', stack[stack.length - 1]!.start);
  try {
    new RegExp(pattern, 'iu');
  } catch {
    return refuse('does_not_compile', 0);
  }
  return { ok: true };
};
