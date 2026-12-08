import { act, renderHook } from '@testing-library/react-native';
import { usePreferencesStore } from '@/stores/preferences';
import { messageOr, useTranslate } from './i18n';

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
