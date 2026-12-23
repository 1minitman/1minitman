import { describe, expect, test } from 'bun:test';
import type { Catalogue, CatalogueSet } from './domain/options';
import { answersCompleteLifestyle, changeCompletesCareer } from './domain/upgrade-steps';

// P-0877 (TRX-652; GAP-MOD10-01, GAP-MOD10-13): which saves complete P1 and P2.

const set = (key: string, premiumOnly: boolean): CatalogueSet => ({
  key,
  labelKey: `set.${key}`,
  questionKey: null,
  sort: 0,
  inProfile: true,
  inPreferences: true,
  multiSelect: false,
  maxSelect: null,
  needsConsent: null,
  premiumOnly,
  canBeDealbreaker: true,
  options: new Map(),
});
const catalogue: Catalogue = new Map([
  ['smoking', set('smoking', false)],
  ['drinking', set('drinking', true)],
]);

describe('the upgrade steps a save completes', () => {
  test('P1: a premium section answered, "prefer not to say" included; not a basic one, nor a cleared one', () => {
    expect([
      answersCompleteLifestyle({ drinking: ['never'] }, catalogue),
      answersCompleteLifestyle({ drinking: ['prefer_not_to_say'] }, catalogue),
      answersCompleteLifestyle({ smoking: ['never'] }, catalogue),
      answersCompleteLifestyle({ drinking: [] }, catalogue),
      answersCompleteLifestyle({ unknown: ['x'] }, catalogue),
    ]).toEqual([true, true, false, false, false]);
  });

  test('P2: a job title, an employer or an industry set; blanks and clears are not', () => {
    expect([
      changeCompletesCareer({ job_title: 'Engineer' }),
      changeCompletesCareer({ employer: 'Acme' }),
      changeCompletesCareer({ industry_id: 4 }),
      changeCompletesCareer({ job_title: '   ' }),
      changeCompletesCareer({ job_title: null, industry_id: null }),
      changeCompletesCareer({}),
    ]).toEqual([true, true, true, false, false, false]);
  });
});
