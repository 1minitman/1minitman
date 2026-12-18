import { mainPhoto, missingInPlanOrder, tierOf } from './profile';
import type { Me } from './settings';

type Slot = Me['media'][number];
const slot = (extra: Partial<Slot>): Slot => ({
  media_id: '0190f0f0-0000-7000-8000-0000000000b1',
  kind: 'photo',
  position: 1,
  is_main: true,
  status: 'active',
  face_match: 'match',
  moderation_status: 'approved',
  hidden_reason: null,
  url: 'https://media.example.test/main.webp',
  url_expires_at: '2026-12-18T12:00:00.000Z',
  ...extra,
});

describe('D14 profile helpers (P-0663)', () => {
  test('the ring tier: unverified basic, verified Black Badge, CLASSIC premium, SUPER gold', () => {
    expect(
      (['BASIC', 'PENDING_REVIEW', 'ACTIVE', 'CLASSIC', 'SUPER'] as const).map(tierOf),
    ).toEqual(['basic', 'basic', 'blackBadge', 'premium', 'gold']);
  });

  test('the main photo is the main photo slot with a URL, never a clip or one still processing', () => {
    const main = slot({});
    expect(mainPhoto([slot({ is_main: false, position: 2 }), main])).toBe(main);
    expect(mainPhoto([slot({ url: null })])).toBeNull();
    expect(mainPhoto([slot({ kind: 'clip' })])).toBeNull();
    expect(mainPhoto([])).toBeNull();
  });

  test("the hint's missing elements come in the plan's order, not the API's weight order", () => {
    expect(missingInPlanOrder(['voice_prompt', 'photos'])).toEqual(['photos', 'voice_prompt']);
    expect(missingInPlanOrder(['languages'])).toEqual(['languages']);
    expect(missingInPlanOrder([])).toEqual([]);
  });
});
