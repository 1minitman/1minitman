import { describe, expect, it } from 'vitest';
import { t } from './i18n';

describe('t', () => {
  it('returns the catalogue text', () => {
    expect(t('admin.common.cancel')).toBe('Cancel');
  });

  it('fills named placeholders, including zero', () => {
    expect(t('admin.common.select_all_on_page', { count: 0 })).toBe('Select all 0 on this page');
    expect(t('admin.common.showing_range', { from: 1, to: 50, total: '1,200' })).toBe(
      'Showing 1–50 of about 1,200',
    );
  });

  it('leaves a placeholder it was given no value for, so the mistake is visible', () => {
    expect(t('admin.common.sort_by', {})).toBe('Sort by {column}');
  });
});

describe('plurals (P-1094)', () => {
  it('counts agree: one minute, two minutes; one second to wait', () => {
    expect(t('admin.idle.minutes', { minutes: 1 })).toBe('1 minute');
    expect(t('admin.idle.minutes', { minutes: 2 })).toBe('2 minutes');
    expect(t('admin.translations.publish_title', { count: 1 })).toBe(
      'Publish 1 reviewed translation?',
    );
    expect(t('error.rate_limited', { seconds: 1 })).toBe(
      "That's a lot of tries. Wait 1 second and try again.",
    );
  });
});
