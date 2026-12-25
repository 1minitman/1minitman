import { createOverlayTranslator } from './catalogue';
import { timeAgo } from './relative-time';

// P-1004 (TRX-780): PM5 crashed where the JavaScript engine has no `Intl.RelativeTimeFormat`
// (Hermes on the iOS simulator: "undefined cannot be used as a constructor"). `timeAgo` uses the
// engine's wording when there is one, else the app's own English words, and never throws.

const t = createOverlayTranslator('en', undefined);
const real = Intl.RelativeTimeFormat;

afterEach(() => {
  (Intl as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = real;
});

describe('timeAgo', () => {
  test('with the engine formatter: its wording, in the language asked for', () => {
    expect(timeAgo(20, 'minute', 'en', t)).toBe('20 minutes ago');
    expect(timeAgo(1, 'day', 'en', t)).toBe('yesterday');
    expect(timeAgo(2, 'hour', 'fr', t)).toBe('il y a 2 heures');
  });

  test('an engine without Intl.RelativeTimeFormat: the app’s words, the same as the engine’s English', () => {
    delete (Intl as { RelativeTimeFormat?: unknown }).RelativeTimeFormat;
    expect(timeAgo(1, 'minute', 'en', t)).toBe('1 minute ago');
    expect(timeAgo(20, 'minute', 'en', t)).toBe('20 minutes ago');
    expect(timeAgo(1, 'hour', 'en', t)).toBe('1 hour ago');
    expect(timeAgo(2, 'hour', 'fr', t)).toBe('2 hours ago');
    expect(timeAgo(1, 'day', 'en', t)).toBe('yesterday');
    expect(timeAgo(3, 'day', 'en', t)).toBe('3 days ago');
  });

  test('a formatter that throws for the locale (no data for it): the app’s words', () => {
    (Intl as { RelativeTimeFormat?: unknown }).RelativeTimeFormat = function Broken() {
      throw new RangeError('Incorrect locale information provided');
    };
    expect(timeAgo(2, 'hour', 'pcm', t)).toBe('2 hours ago');
  });
});
