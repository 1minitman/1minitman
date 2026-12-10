import { parse } from '@formatjs/icu-messageformat-parser';

// What a saved value must satisfy (MOD-02 plan rules 20 and 22, [ADM A25]).

/** Keys whose text is never translated: the brand name and the slogan (rule 22, [WEB §3.8]). */
export const NEVER_TRANSLATED_KEYS: ReadonlySet<string> = new Set(['brand.name', 'brand.slogan']);

export type ValueProblem =
  | { code: 'icu_syntax'; message: string; line: number; column: number }
  | { code: 'too_long'; message: string; max: number }
  | { code: 'not_translatable'; message: string };

/** Length in code points, as `boundedText` counts it, so an emoji counts once. */
const length = (value: string) => [...value].length;

/**
 * Checks an ICU message with the FormatJS parser. Tags are text (`ignoreTag`): no client renders
 * rich text from a catalogue string. A plural or select without `other` is an error, because a
 * count or value the clause list misses would otherwise render nothing.
 */
export const icuProblem = (value: string): ValueProblem | null => {
  try {
    parse(value, { ignoreTag: true, requiresOtherClause: true });
    return null;
  } catch (error) {
    const start = (error as { location?: { start?: { line?: number; column?: number } } }).location
      ?.start;
    const kind = error instanceof Error ? error.message : 'INVALID_MESSAGE';
    const line = start?.line ?? 1;
    const column = start?.column ?? 1;
    return {
      code: 'icu_syntax',
      message: `${kind.toLowerCase().replaceAll('_', ' ')} at line ${line}, column ${column}`,
      line,
      column,
    };
  }
};

/** The first rule a value breaks, or null: rule 22, then ICU syntax, then `max_length`. */
export const valueProblem = (input: {
  key: string;
  locale: string;
  value: string;
  isIcu: boolean;
  maxLength: number | null;
}): ValueProblem | null => {
  if (input.locale !== 'en' && NEVER_TRANSLATED_KEYS.has(input.key)) {
    return { code: 'not_translatable', message: 'The brand name and slogan are never translated' };
  }
  if (input.isIcu) {
    const problem = icuProblem(input.value);
    if (problem) return problem;
  }
  if (input.maxLength !== null && length(input.value) > input.maxLength) {
    return {
      code: 'too_long',
      message: `Must be at most ${input.maxLength} characters`,
      max: input.maxLength,
    };
  }
  return null;
};
