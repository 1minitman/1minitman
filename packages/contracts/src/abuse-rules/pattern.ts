// MOD-09 rule 29 [ADM A17] (P-0482, TRX-275): the complexity check every `regex` abuse rule passes
// before it runs on member text, shared by the API (create, edit and every load of a rule) and the
// A17 console (the pattern field's error with its position).
//
// JavaScript cannot stop a regular expression once it runs, so the guard is static: a pattern is
// refused unless its backtracking is bounded by its own shape. The check counts the ways a pattern
// can match at one place in the text ("paths"): items in sequence multiply, the branches of an
// alternation add, `{n,m}` and `?` multiply by the number of counts they allow (m - n + 1), and an
// unbounded repeat (`*`, `+`, `{n,}`) is counted apart. Refused:
//   * back-references and lookarounds;
//   * a quantified group that holds a quantifier (`(a+)+`) or an alternation (`(a|aa)*`);
//   * a second unbounded repeat anywhere in the pattern, top-level alternatives included (`a*a*b`,
//     `\w+\s*\w+!`, `\d*x|\d*y`): in sequence each one multiplies the work by the length of the
//     text, and side by side each adds its own quadratic run;
//   * anything with more than one path in sequence with the unbounded repeat (`\d?\d*x`,
//     `\d*(?:\d|\d)x`), which multiplies its quadratic work again;
//   * more than `RULE_ATOMS_AFTER_UNBOUNDED` (4) atoms after the unbounded repeat in its sequence
//     (`\d*` then 200 `\d`, then `x`): each one is tried again at every place the repeat can stop;
//   * a bounded repeat over `RULE_REPEAT_MAX` (20) and more than `RULE_PATTERN_MAX_PATHS` (512) paths;
//   * patterns over `RULE_PATTERN_MAX_LENGTH` characters.
// What is accepted runs, on 2,000 characters of adversarial text (the API's `MAX_CHECKED_TEXT`), in
// about a millisecond with bounded repeats only, and a few with the one unbounded repeat (quadratic
// in the text);
// pattern.test.ts and the API's budget test measure both. The check is one pass over the pattern
// with a stack of open groups; it uses no regular expression of its own on the pattern.

export const RULE_PATTERN_MAX_LENGTH = 512;
/** The largest upper bound of a `{n,m}` repeat. */
export const RULE_REPEAT_MAX = 20;
/** The most ways a pattern may match at one place in the text. */
export const RULE_PATTERN_MAX_PATHS = 512;
/** The most atoms after the unbounded repeat in its sequence (a `{n}` counts n). */
export const RULE_ATOMS_AFTER_UNBOUNDED = 4;

export const RULE_PATTERN_REFUSALS = [
  'too_long',
  'backreference',
  'lookaround',
  'nested_quantifier',
  'quantified_alternation',
  'unbounded_repeat',
  'repeat_beside_unbounded',
  'too_long_after_unbounded',
  'repeat_too_large',
  'too_many_paths',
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

/**
 * The cost of a piece of pattern: unbounded repeats on one path, the number of paths, its atoms,
 * and the atoms after its unbounded repeat (when it has one).
 */
interface Cost {
  unbounded: number;
  paths: number;
  atoms: number;
  after: number;
}

interface OpenGroup {
  start: number;
  /** The group holds a quantified atom (directly or in a nested group). */
  quantified: boolean;
  /** The group holds a top-level `|`. */
  alternation: boolean;
  /** The alternatives closed so far: the most of each count of one, the sum of paths. */
  closed: Cost;
  /** The alternative being read. */
  sequence: Cost;
}

class Refused extends Error {
  constructor(
    readonly reason: RulePatternRefusal,
    readonly position: number,
  ) {
    super(reason);
  }
}

const isDigit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';

interface Quantifier {
  length: number;
  /** Upper bound; null when unbounded. */
  max: number | null;
  min: number;
}

/** The `{n}`, `{n,}` or `{n,m}` quantifier starting at `i`, else null. */
const braceQuantifier = (pattern: string, i: number): Quantifier | null => {
  if (pattern[i] !== '{') return null;
  let j = i + 1;
  if (!isDigit(pattern[j])) return null;
  const minStart = j;
  while (isDigit(pattern[j])) j += 1;
  const min = Number(pattern.slice(minStart, j));
  let max: number | null = min;
  if (pattern[j] === ',') {
    j += 1;
    const maxStart = j;
    while (isDigit(pattern[j])) j += 1;
    max = j === maxStart ? null : Number(pattern.slice(maxStart, j));
  }
  return pattern[j] === '}' ? { length: j + 1 - i, min, max } : null;
};

/** The quantifier at `i` (with a lazy `?`), else null. */
const quantifierAt = (pattern: string, i: number): Quantifier | null => {
  const c = pattern[i];
  const found: Quantifier | null =
    c === '*'
      ? { length: 1, min: 0, max: null }
      : c === '+'
        ? { length: 1, min: 1, max: null }
        : c === '?'
          ? { length: 1, min: 0, max: 1 }
          : braceQuantifier(pattern, i);
  if (found && pattern[i + found.length] === '?') found.length += 1;
  return found;
};

const fresh = (): Cost => ({ unbounded: 0, paths: 1, atoms: 0, after: 0 });
const ATOM: Cost = { unbounded: 0, paths: 1, atoms: 1, after: 0 };
/** `^`, `$`, `\b` and `\B` match no character: no atom to try again. */
const ANCHOR: Cost = { unbounded: 0, paths: 1, atoms: 0, after: 0 };

const openGroup = (start: number): OpenGroup => ({
  start,
  quantified: false,
  alternation: false,
  closed: { unbounded: 0, paths: 0, atoms: 0, after: 0 },
  sequence: fresh(),
});

/** Adds one item to the sequence being read, refusing what the rules above refuse. */
const append = (group: OpenGroup, item: Cost, position: number) => {
  const sequence = group.sequence;
  if (sequence.unbounded > 0) sequence.after += item.atoms;
  else if (item.unbounded > 0) sequence.after = item.after;
  sequence.atoms += item.atoms;
  sequence.unbounded += item.unbounded;
  sequence.paths *= item.paths;
  if (sequence.unbounded > 0 && sequence.paths > 1) {
    throw new Refused('repeat_beside_unbounded', position);
  }
  if (sequence.paths > RULE_PATTERN_MAX_PATHS) throw new Refused('too_many_paths', position);
  if (sequence.after > RULE_ATOMS_AFTER_UNBOUNDED) {
    throw new Refused('too_long_after_unbounded', position);
  }
};

/** Closes the alternative being read into the group's total. */
const closeAlternative = (group: OpenGroup) => {
  group.closed.unbounded = Math.max(group.closed.unbounded, group.sequence.unbounded);
  group.closed.paths += group.sequence.paths;
  group.closed.atoms = Math.max(group.closed.atoms, group.sequence.atoms);
  group.closed.after = Math.max(group.closed.after, group.sequence.after);
  group.sequence = fresh();
  if (group.closed.paths > RULE_PATTERN_MAX_PATHS) {
    throw new Refused('too_many_paths', group.start);
  }
};

/** The cost of `atom` repeated by `quantifier`. */
const repeated = (atom: Cost, quantifier: Quantifier | null, position: number): Cost => {
  if (!quantifier) return atom;
  if (quantifier.max === null) {
    return { unbounded: atom.unbounded + 1, paths: atom.paths, atoms: atom.atoms, after: 0 };
  }
  if (quantifier.max > RULE_REPEAT_MAX) throw new Refused('repeat_too_large', position);
  return {
    unbounded: atom.unbounded,
    paths: atom.paths * (quantifier.max - quantifier.min + 1),
    atoms: atom.atoms * quantifier.max,
    after: atom.after,
  };
};

const check = (pattern: string) => {
  const stack: OpenGroup[] = [openGroup(0)];
  /** Unbounded repeats in the whole pattern, whatever alternative they sit in. */
  let unbounded = 0;
  const countUnbounded = (quantifier: Quantifier | null, position: number) => {
    if (quantifier?.max !== null || !quantifier) return;
    unbounded += 1;
    if (unbounded > 1) throw new Refused('unbounded_repeat', position);
  };
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    const top = stack[stack.length - 1]!;
    let atomEnd = i + 1;
    let atom = ATOM;
    if (c === '^' || c === '$') {
      atom = ANCHOR;
    } else if (c === '\\') {
      const next = pattern[i + 1];
      if ((isDigit(next) && next !== '0') || next === 'k') throw new Refused('backreference', i);
      if (next === 'b' || next === 'B') atom = ANCHOR;
      atomEnd = i + 2;
    } else if (c === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j += 1;
      while (j < pattern.length && pattern[j] !== ']') j += pattern[j] === '\\' ? 2 : 1;
      atomEnd = j + 1;
    } else if (c === '(') {
      if (pattern[i + 1] === '?') {
        const kind = pattern[i + 2];
        if (kind === '=' || kind === '!') throw new Refused('lookaround', i);
        if (kind === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          throw new Refused('lookaround', i);
        }
      }
      stack.push(openGroup(i));
      i += 1;
      continue;
    } else if (c === ')') {
      if (stack.length === 1) throw new Refused('does_not_compile', i);
      const group = stack.pop()!;
      closeAlternative(group);
      const parent = stack[stack.length - 1]!;
      const quantifier = quantifierAt(pattern, i + 1);
      if (quantifier) {
        if (group.quantified) throw new Refused('nested_quantifier', group.start);
        if (group.alternation) throw new Refused('quantified_alternation', group.start);
        parent.quantified = true;
      } else if (group.quantified) {
        parent.quantified = true;
      }
      countUnbounded(quantifier, group.start);
      append(parent, repeated(group.closed, quantifier, group.start), group.start);
      i += 1 + (quantifier?.length ?? 0);
      continue;
    } else if (c === '|') {
      top.alternation = true;
      closeAlternative(top);
      i += 1;
      continue;
    }
    const quantifier = quantifierAt(pattern, atomEnd);
    if (quantifier) top.quantified = true;
    countUnbounded(quantifier, i);
    append(top, repeated(atom, quantifier, i), i);
    i = atomEnd + (quantifier?.length ?? 0);
  }
  if (stack.length > 1) throw new Refused('does_not_compile', stack[stack.length - 1]!.start);
  closeAlternative(stack[0]!);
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
  try {
    check(pattern);
  } catch (error) {
    if (error instanceof Refused) return refuse(error.reason, error.position);
    throw error;
  }
  try {
    new RegExp(pattern, 'iu');
  } catch {
    return refuse('does_not_compile', 0);
  }
  return { ok: true };
};
