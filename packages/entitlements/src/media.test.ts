import { describe, expect, test } from 'bun:test';
import { MEDIA_CAP_KEYS, mediaCapUpsell } from './index';

describe('media caps (MOD-04 plan §4.4, rule 6)', () => {
  test('each slotted kind is capped by its own entitlement', () => {
    expect(MEDIA_CAP_KEYS).toEqual({ photo: 'media.photos_max', clip: 'media.clips_max' });
  });

  test('the upsell follows the role ladder; Gold has none (1MM-STD-13 §5.1)', () => {
    expect(mediaCapUpsell('BASIC')).toBe('B0');
    expect(mediaCapUpsell('PENDING_REVIEW')).toBe('D15?plan=premium');
    expect(mediaCapUpsell('ACTIVE')).toBe('D15?plan=premium');
    expect(mediaCapUpsell('CLASSIC')).toBe('D15?plan=gold');
    expect(mediaCapUpsell('SUPER')).toBeNull();
  });
});
