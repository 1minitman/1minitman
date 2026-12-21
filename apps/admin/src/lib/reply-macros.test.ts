import { describe, expect, test } from 'vitest';
import {
  fillNickname,
  filledMacro,
  insertAt,
  macroText,
  placeholdersIn,
  type ReplyMacro,
} from './reply-macros';

const MACRO: ReplyMacro = {
  id: '0193f1a2-0000-7000-8000-000000000001',
  name: 'Refund on the way',
  body: {
    en: 'Hi {nickname}, your refund is on the way.',
    pcm: 'How far {nickname}, your refund dey come.',
    fr: '  ',
  },
  topic_key: 'billing',
};

describe('the text for this member (P-0761)', () => {
  test('their locale when the macro has it; English otherwise or when unknown', () => {
    expect(macroText(MACRO, 'pcm')).toBe('How far {nickname}, your refund dey come.');
    expect(macroText(MACRO, 'fr')).toBe(MACRO.body.en);
    expect(macroText(MACRO, null)).toBe(MACRO.body.en);
    expect(macroText({ ...MACRO, body: { en: 'Only English' } }, 'pcm')).toBe('Only English');
  });

  test('{nickname} filled everywhere; left as it is with no nickname', () => {
    expect(fillNickname('{nickname}, {nickname}!', 'Ada')).toBe('Ada, Ada!');
    expect(fillNickname('Hi {nickname}', null)).toBe('Hi {nickname}');
    expect(filledMacro(MACRO, { member_nickname: 'Ada', member_locale: 'pcm' })).toBe(
      'How far Ada, your refund dey come.',
    );
    expect(filledMacro(MACRO, { member_nickname: null, member_locale: null })).toBe(
      'Hi {nickname}, your refund is on the way.',
    );
  });

  test('a nickname that looks like a placeholder stays text (one pass, no re-scan)', () => {
    expect(fillNickname('Hi {nickname}', '{nickname}x')).toBe('Hi {nickname}x');
  });
});

describe('placeholdersIn: what keeps Send disabled', () => {
  test('{nickname} and any other {word}, once each', () => {
    expect(placeholdersIn('Hi {nickname}, {nickname} and {first_name}')).toEqual([
      '{nickname}',
      '{first_name}',
    ]);
  });

  test('plain text, braces that are not a word, and empty braces are fine', () => {
    expect(placeholdersIn('Thanks, all sorted.')).toEqual([]);
    expect(placeholdersIn('Use {} or { nickname } or {1abc}')).toEqual([]);
  });
});

describe('insertAt', () => {
  test('at the caret, or at the end by default; the caret after the text', () => {
    expect(insertAt('Hello world', ' dear', 5)).toEqual({ text: 'Hello dear world', caret: 10 });
    expect(insertAt('Hello', ' there')).toEqual({ text: 'Hello there', caret: 11 });
  });

  test('a selection is replaced; nothing else is', () => {
    expect(insertAt('Hello XXX world', 'dear', 6, 9)).toEqual({
      text: 'Hello dear world',
      caret: 10,
    });
  });

  test('out-of-range positions are clamped', () => {
    expect(insertAt('Hi', '!', 99, 120)).toEqual({ text: 'Hi!', caret: 3 });
  });
});
