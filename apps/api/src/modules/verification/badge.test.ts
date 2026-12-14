import { describe, expect, test } from 'bun:test';
import { derivedSteps, effectiveSteps, RECORDED_STEPS } from './domain/steps';
import { suggestVibes } from './domain/vibes';
import { withStep } from './domain/steps';

// The stepper and the B7 suggestions without a database (MOD-06-API-02, P-0410, TRX-221, TRX-070).

const none = { mainPhotoAccepted: false, hasBio: false };

describe('the stepper (rule 4, TRX-221)', () => {
  test('a new application is on phone; recorded steps move it along in stepper order', () => {
    expect(effectiveSteps([], none)).toEqual({ steps_done: [], current_step: 'phone' });
    expect(effectiveSteps(['consent', 'phone'], none)).toEqual({
      steps_done: ['phone', 'consent'],
      current_step: 'photo',
    });
  });

  test('photo, about and media come from state, never from the stored array', () => {
    expect(derivedSteps({ mainPhotoAccepted: true, hasBio: false })).toEqual(['photo', 'media']);
    expect(derivedSteps({ mainPhotoAccepted: false, hasBio: true })).toEqual(['about']);
    // A stored `photo` (written by anything) does not count; the state does.
    expect(effectiveSteps(['phone', 'consent', 'photo'], none).current_step).toBe('photo');
    expect(
      effectiveSteps(['phone', 'consent', 'face_check'], { mainPhotoAccepted: true, hasBio: true }),
    ).toEqual({
      steps_done: ['phone', 'consent', 'photo', 'face_check', 'about', 'media'],
      current_step: 'vibe',
    });
  });

  test('everything done but paying is on pay; all done stays on pay', () => {
    const all = ['phone', 'consent', 'face_check', 'vibe'];
    const state = { mainPhotoAccepted: true, hasBio: true };
    expect(effectiveSteps(all, state).current_step).toBe('pay');
    expect(effectiveSteps([...all, 'pay'], state)).toEqual({
      steps_done: ['phone', 'consent', 'photo', 'face_check', 'about', 'vibe', 'media', 'pay'],
      current_step: 'pay',
    });
  });

  test('only recorded steps are stored, in order, once', () => {
    expect([...RECORDED_STEPS]).toEqual(['phone', 'consent', 'face_check', 'vibe', 'pay']);
    expect(withStep(['consent'], 'phone')).toEqual(['phone', 'consent']);
    expect(withStep(['phone'], 'phone')).toEqual(['phone']);
    expect(withStep(['phone', 'about'], 'photo')).toEqual(['phone']);
  });
});

describe('B7 suggestions (TRX-070)', () => {
  const tags = [
    { id: 1, slug: 'afrobeats', aliases: ['afro beats', 'burna'] },
    { id: 2, slug: 'hiking', aliases: ['hike', 'trail'] },
    { id: 3, slug: 'jollof-rice', aliases: [] },
    { id: 4, slug: 'tennis', aliases: ['ten'] },
  ];

  test('aliases and slugs as whole words or phrases, case, accents and punctuation ignored', () => {
    expect(
      suggestVibes('Big on AFRO-BEATS, weekend Trail runs; jollof rice always.', tags),
    ).toEqual([1, 2, 3]);
    // `ten` inside `often` is not a match.
    expect(suggestVibes('I travel often', tags)).toEqual([]);
    expect(suggestVibes('Café hike', [{ id: 9, slug: 'cafe', aliases: [] }, ...tags])).toEqual([
      9, 2,
    ]);
  });

  test('no bio is no suggestion; at most ten', () => {
    expect(suggestVibes('', tags)).toEqual([]);
    expect(suggestVibes('   ', tags)).toEqual([]);
    const many = Array.from({ length: 12 }, (_, i) => ({
      id: i + 1,
      slug: `tag${i}`,
      aliases: ['go'],
    }));
    expect(suggestVibes('let us go', many)).toHaveLength(10);
  });
});
