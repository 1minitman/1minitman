import { usePreferencesStore } from '@/stores/preferences';
import { dateLocale, fillMessage } from './format';

describe('fillMessage', () => {
  it('fills each named place, as text', () => {
    expect(fillMessage('Wait {seconds} seconds, {name}.', { seconds: 30, name: 'now' })).toBe(
      'Wait 30 seconds, now.',
    );
  });

  it('leaves a place with no value as written, never "undefined"', () => {
    expect(fillMessage('Reference {request_id}.', {})).toBe('Reference {request_id}.');
    expect(fillMessage('No places here.', { request_id: 'x' })).toBe('No places here.');
  });
});

describe('plurals and locales (P-1085)', () => {
  afterEach(() => usePreferencesStore.getState().setLocale('en'));

  it("counts by the member's language: English 1 is singular, French 0 is too", () => {
    const members = '{count, plural, one {# member} other {# members}}';
    expect(fillMessage(members, { count: 1 })).toBe('1 member');
    expect(fillMessage(members, { count: 0 })).toBe('0 members');
    usePreferencesStore.getState().setLocale('fr');
    expect(fillMessage(members, { count: 0 })).toBe('0 member');
  });

  it('formats Naijá and English dates as Nigerian English (STD-17 section 6)', () => {
    expect(dateLocale('pcm')).toBe('en-NG');
    expect(dateLocale('en')).toBe('en-NG');
    expect(dateLocale('fr')).toBe('fr');
    expect(dateLocale('de-DE')).toBe('de-DE');
  });
});
