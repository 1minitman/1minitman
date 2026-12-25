import { act, renderHook } from '@testing-library/react-native';
import { usePreferencesStore } from '@/stores/preferences';
import type { MessageKey } from '@1minitman/i18n';
import { errorFromResponse } from './errors';
import { errorText, fieldErrorText, firstFieldErrorText, messageOr, useTranslate } from './i18n';

// pcm and fr are empty until their native review, so a real catalogue cannot show a change of
// language. This one answers with the language it was asked for.
jest.mock('@1minitman/i18n', () => ({
  ...jest.requireActual<object>('@1minitman/i18n'),
  createTranslator: (locale: string) => (key: string) =>
    key === 'missing.key' ? undefined : `${locale}:${key}`,
}));

afterEach(async () => {
  await act(() => usePreferencesStore.getState().reset());
});

describe('useTranslate', () => {
  it('speaks English until a language is set', async () => {
    const { result } = await renderHook(() => useTranslate());
    expect(result.current('tabs.specs')).toBe('en:tabs.specs');
  });

  it('changes what is on screen when the language changes', async () => {
    const { result } = await renderHook(() => useTranslate());
    await act(() => usePreferencesStore.getState().setLocale('fr'));
    expect(result.current('tabs.specs')).toBe('fr:tabs.specs');
  });

  it('keeps the same function while the language stays the same', async () => {
    const { result, rerender } = await renderHook(() => useTranslate());
    const first = result.current;
    await rerender({});
    expect(result.current).toBe(first);
  });
});

describe('messageOr', () => {
  it('uses the fallback wording for a key this build does not have', async () => {
    const { result } = await renderHook(() => useTranslate());
    expect(messageOr(result.current, 'missing.key', 'common.retry')).toBe('en:common.retry');
    expect(messageOr(result.current, 'tabs.likes', 'common.retry')).toBe('en:tabs.likes');
  });
});

// P-1012 (TRX-788): a refusal's wording with its values filled, and a field's own message.
const WORDS: Record<string, string> = {
  'error.rate_limited': 'Wait {seconds} seconds and try again.',
  'error.internal': 'Something went wrong. Reference {request_id}.',
  'error.validation': 'Check the highlighted fields.',
  'error.field.invalid_format': 'Check {label}: it is not in the right format.',
};
const words = (key: MessageKey) => WORDS[key] as string;
const refusal = (status: number, reason: string, extra: Record<string, unknown> = {}) =>
  errorFromResponse(
    status,
    {
      type: `tag:1minitman.com,2026:problem:${reason}`,
      title: 'Title',
      status,
      instance: '/v1/thing',
      request_id: 'req_12345678',
      reason,
      ...extra,
    },
    null,
  );

describe('errorText', () => {
  it('fills the wait of a 429 and the reference, never leaving a place as written', () => {
    expect(errorText(words, refusal(429, 'rate_limited', { retry_after_seconds: 42 }))).toBe(
      'Wait 42 seconds and try again.',
    );
    expect(errorText(words, refusal(500, 'internal'))).toBe(
      'Something went wrong. Reference req_12345678.',
    );
  });
});

describe('fieldErrorText', () => {
  it("words a 422's error for its field with the field's label; null for another field", () => {
    const error = refusal(422, 'validation', {
      errors: [{ path: 'phone', code: 'invalid_format', message: 'Invalid' }],
    });
    expect(fieldErrorText(words, error, 'phone', 'your number')).toBe(
      'Check your number: it is not in the right format.',
    );
    expect(fieldErrorText(words, error, 'email', 'your e-mail')).toBeNull();
    expect(fieldErrorText(words, null, 'phone', 'your number')).toBeNull();
  });
});

describe('firstFieldErrorText', () => {
  it("words a 422's first field error with the screen's label; null when no field is named", () => {
    const error = refusal(422, 'validation', {
      errors: [{ path: 'countries.0', code: 'invalid_format', message: 'Invalid' }],
    });
    expect(firstFieldErrorText(words, error, 'your countries')).toBe(
      'Check your countries: it is not in the right format.',
    );
    expect(firstFieldErrorText(words, refusal(500, 'internal'), 'x')).toBeNull();
    expect(firstFieldErrorText(words, null, 'x')).toBeNull();
  });
});
