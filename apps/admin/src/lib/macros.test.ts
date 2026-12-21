import { describe, expect, test } from 'vitest';
import {
  emptyMacroForm,
  macroBody,
  macroCreate,
  macroEtag,
  macroForm,
  macroFormErrors,
  macroLocales,
  macroPatch,
  macroSearch,
  refusedLocales,
  type SupportMacro,
} from './macros';

const MACRO: SupportMacro = {
  id: '0193f1a2-0000-7000-8000-000000000001',
  name: 'Refund on the way',
  body: { en: 'Hi {nickname}, your refund is on the way.', fr: 'Bonjour {nickname}.' },
  topic_key: 'billing',
  is_active: true,
  created_at: '2026-12-01T10:00:00.000000Z',
  updated_at: '2026-12-20T09:15:30.123456Z',
};

describe('macroEtag: updated_at in microseconds, as the API sets it', () => {
  test('exact to the microsecond, quoted', () => {
    // 2026-12-20T09:15:30Z is 1797758130 seconds after the epoch.
    expect(macroEtag('2026-12-20T09:15:30.123456Z')).toBe(
      `"${(BigInt(Date.parse('2026-12-20T09:15:30Z')) * 1000n + 123456n).toString()}"`,
    );
    expect(macroEtag('2026-12-20T09:15:30.123456Z')).toBe('"1797758130123456"');
  });

  test('a shorter fraction, none, or an offset', () => {
    expect(macroEtag('2026-12-20T09:15:30.5Z')).toBe('"1797758130500000"');
    expect(macroEtag('2026-12-20T09:15:30Z')).toBe('"1797758130000000"');
    expect(macroEtag('2026-12-20T10:15:30.000001+01:00')).toBe('"1797758130000001"');
  });

  test('anything else gives no tag (the API then refuses the change, 428 or 412)', () => {
    expect(macroEtag('yesterday')).toBe('');
    expect(macroEtag('2026-12-20T09:15:30.1234567Z')).toBe('');
  });
});

describe('the form', () => {
  test('starts from the macro; an optional locale with no text is empty', () => {
    expect(macroForm(MACRO)).toEqual({
      name: 'Refund on the way',
      topic: 'billing',
      active: true,
      text: { en: MACRO.body.en, pcm: '', fr: 'Bonjour {nickname}.' },
      reason: '',
    });
  });

  test('errors: name 2 to 80, en required, topic up to 60, a reason of 5 or more', () => {
    expect(macroFormErrors(emptyMacroForm())).toEqual(['name', 'en', 'reason']);
    const ok = { ...macroForm(MACRO), reason: 'Updated wording' };
    expect(macroFormErrors(ok)).toEqual([]);
    expect(macroFormErrors({ ...ok, name: 'x' })).toEqual(['name']);
    expect(macroFormErrors({ ...ok, topic: 't'.repeat(61) })).toEqual(['topic']);
    expect(macroFormErrors({ ...ok, text: { ...ok.text, en: '   ' } })).toEqual(['en']);
    expect(macroFormErrors({ ...ok, reason: 'abc ' })).toEqual(['reason']);
  });

  test('the body sends en always and another locale only with text', () => {
    const form = { ...emptyMacroForm(), text: { en: ' Hello ', pcm: '  ', fr: 'Salut' } };
    expect(macroBody(form)).toEqual({ en: 'Hello', fr: 'Salut' });
  });

  test('a new macro: trimmed, no topic when blank', () => {
    const form = {
      ...emptyMacroForm(),
      name: ' Welcome ',
      text: { en: 'Hi {nickname}', pcm: '', fr: '' },
      reason: 'New macro for onboarding',
    };
    expect(macroCreate(form)).toEqual({
      name: 'Welcome',
      body: { en: 'Hi {nickname}' },
      is_active: true,
      reason: 'New macro for onboarding',
    });
  });
});

describe('macroPatch: only what changed', () => {
  const base = { ...macroForm(MACRO), reason: 'Tidy up' };

  test('nothing changed is null', () => {
    expect(macroPatch(MACRO, base)).toBeNull();
  });

  test('one field, with the reason', () => {
    expect(macroPatch(MACRO, { ...base, active: false })).toEqual({
      is_active: false,
      reason: 'Tidy up',
    });
  });

  test('a blank topic clears it (null)', () => {
    expect(macroPatch(MACRO, { ...base, topic: ' ' })).toEqual({
      topic_key: null,
      reason: 'Tidy up',
    });
  });

  test('any locale changed sends the whole body; removing a locale drops it', () => {
    expect(macroPatch(MACRO, { ...base, text: { ...base.text, fr: '' } })).toEqual({
      body: { en: MACRO.body.en },
      reason: 'Tidy up',
    });
    expect(
      macroPatch(MACRO, { ...base, text: { ...base.text, pcm: 'How far {nickname}' } }),
    ).toEqual({
      body: { en: MACRO.body.en, pcm: 'How far {nickname}', fr: 'Bonjour {nickname}.' },
      reason: 'Tidy up',
    });
  });
});

describe('the rest', () => {
  test('the URL keeps a valid filter and the open macro', () => {
    expect(macroSearch({ active: true, edit: 'new' })).toEqual({ active: true, edit: 'new' });
    expect(macroSearch({ active: 'false' })).toEqual({ active: false });
    expect(macroSearch({ active: 'maybe', edit: '' })).toEqual({});
  });

  test('the locales a macro has, en first', () => {
    expect(macroLocales(MACRO)).toEqual(['en', 'fr']);
  });

  test('the locales a 422 refused', () => {
    expect(refusedLocales([{ path: 'body.fr' }, { path: 'name' }, { path: 'body.en' }])).toEqual([
      'en',
      'fr',
    ]);
  });
});
