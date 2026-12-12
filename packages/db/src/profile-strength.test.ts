import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_STRENGTH_WEIGHTS,
  parseStrengthWeights,
  profileStrength,
  strengthShares,
  type StrengthInputs,
} from './profile-strength';

const empty: StrengthInputs = {
  approvedPhotos: 0,
  photosMax: 3,
  livePrompts: 0,
  hasVoicePrompt: false,
  hasBio: false,
  vibes: 0,
  languages: 0,
  openSpecSets: 10,
  answeredSpecSets: 0,
};
const full: StrengthInputs = {
  ...empty,
  approvedPhotos: 3,
  livePrompts: 3,
  hasVoicePrompt: true,
  hasBio: true,
  vibes: 4,
  languages: 2,
  answeredSpecSets: 10,
};

describe('profileStrength (TRX-069)', () => {
  test('an empty profile is 0 and a complete one 100', () => {
    expect(profileStrength(empty, DEFAULT_STRENGTH_WEIGHTS).score).toBe(0);
    expect(profileStrength(full, DEFAULT_STRENGTH_WEIGHTS)).toEqual({ score: 100, hint: [] });
  });

  test('photos count against min(3, photos_max), so a Free member with one photo reaches the full share', () => {
    expect(strengthShares({ ...empty, approvedPhotos: 1, photosMax: 1 }).photos).toBe(1);
    expect(strengthShares({ ...empty, approvedPhotos: 2, photosMax: 20 }).photos).toBeCloseTo(
      2 / 3,
    );
    expect(strengthShares({ ...empty, approvedPhotos: 9, photosMax: 20 }).photos).toBe(1);
  });

  test('prompts are live answers over 3; specs the share of open sets answered', () => {
    const shares = strengthShares({ ...empty, livePrompts: 2, answeredSpecSets: 5 });
    expect(shares.prompts).toBeCloseTo(2 / 3);
    expect(shares.specs).toBe(0.5);
    expect(strengthShares({ ...empty, openSpecSets: 0 }).specs).toBe(0);
  });

  test('bio, voice prompt, vibes and languages count whole when present', () => {
    const shares = strengthShares({
      ...empty,
      hasBio: true,
      hasVoicePrompt: true,
      vibes: 1,
      languages: 1,
    });
    expect([shares.bio, shares.voice_prompt, shares.vibes, shares.languages]).toEqual([1, 1, 1, 1]);
  });

  test('the score is the rounded weighted sum', () => {
    // photos 2/3 × 40 = 26.67, bio 15, prompts 1/3 × 15 = 5 → 46.67 → 47
    const inputs = { ...empty, approvedPhotos: 2, hasBio: true, livePrompts: 1 };
    expect(profileStrength(inputs, DEFAULT_STRENGTH_WEIGHTS).score).toBe(47);
  });

  test('the hint names the two missing elements with the largest unearned weight', () => {
    expect(profileStrength(empty, DEFAULT_STRENGTH_WEIGHTS).hint).toEqual(['photos', 'bio']);
    // photos done: bio, prompts and specs tie at 15; the first two in element order win.
    expect(profileStrength({ ...empty, approvedPhotos: 3 }, DEFAULT_STRENGTH_WEIGHTS).hint).toEqual(
      ['bio', 'prompts'],
    );
    // half the specs answered leaves 7.5 unearned: below bio's and prompts' 15.
    const almost = { ...full, hasVoicePrompt: false, answeredSpecSets: 5 };
    expect(profileStrength(almost, DEFAULT_STRENGTH_WEIGHTS).hint).toEqual([
      'specs',
      'voice_prompt',
    ]);
  });

  test("the owner's weights drive the score, held to 0–100", () => {
    const weights = { ...DEFAULT_STRENGTH_WEIGHTS, photos: 0, bio: 200 };
    expect(profileStrength({ ...empty, hasBio: true }, weights).score).toBe(100);
  });
});

describe('parseStrengthWeights', () => {
  test('reads a complete key and falls back whole for anything else', () => {
    const custom = { ...DEFAULT_STRENGTH_WEIGHTS, photos: 50, bio: 5 };
    expect(parseStrengthWeights(custom)).toEqual(custom);
    for (const bad of [
      null,
      'x',
      [],
      { ...DEFAULT_STRENGTH_WEIGHTS, photos: -1 },
      { photos: 40 },
      { ...DEFAULT_STRENGTH_WEIGHTS, bio: '15' },
    ]) {
      expect(parseStrengthWeights(bad)).toEqual(DEFAULT_STRENGTH_WEIGHTS);
    }
  });
});
