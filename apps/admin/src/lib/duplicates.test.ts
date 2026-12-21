import type { AdminSanctionOptions } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import {
  accountsOf,
  duplicateBody,
  duplicateProblem,
  duplicateReasons,
  EMPTY_DUPLICATE,
  memberIdOf,
  outcomesOffered,
  shortId,
  type DuplicateDraft,
} from './duplicates';

const SELF = '0191a2b3-c4d5-7e6f-8a9b-0c1d2e3f4a5b';
const OTHER = '0191a2b3-c4d5-7e6f-8a9b-1111aaaa2222';

const draft = (over: Partial<DuplicateDraft>): DuplicateDraft => ({
  ...EMPTY_DUPLICATE,
  otherId: OTHER,
  ...over,
});

describe('memberIdOf: a whole member id only', () => {
  test('trimmed and lower-cased', () => {
    expect(memberIdOf(`  ${OTHER.toUpperCase()} `)).toBe(OTHER);
  });

  test('a short id, an email, a phone or text is not one', () => {
    for (const text of ['aaaa2222', 'ada@example.test', '+2348012345678', 'Kofi', '']) {
      expect(memberIdOf(text)).toBeNull();
    }
  });

  test('the short id is the last 8', () => {
    expect(shortId(OTHER)).toBe('aaaa2222');
  });
});

describe('duplicateProblem', () => {
  test('in order: the id, the same account, the side, the outcome, the code', () => {
    expect(duplicateProblem(SELF, draft({ otherId: 'aaaa2222' }))).toBe('bad_id');
    expect(duplicateProblem(SELF, draft({ otherId: SELF.toUpperCase() }))).toBe('same_account');
    expect(duplicateProblem(SELF, draft({}))).toBe('no_close');
    expect(duplicateProblem(SELF, draft({ close: 'this' }))).toBe('no_outcome');
    expect(duplicateProblem(SELF, draft({ close: 'this', outcome: 'ban_evasion' }))).toBe(
      'no_code',
    );
    expect(
      duplicateProblem(SELF, draft({ close: 'this', outcome: 'ban_evasion', reasonCode: 'x' })),
    ).toBeUndefined();
    expect(duplicateProblem(SELF, draft({ close: 'other', outcome: 'innocent' }))).toBeUndefined();
  });

  test('which account closes is never preset', () => {
    expect(EMPTY_DUPLICATE.close).toBe('');
  });
});

describe('accountsOf and duplicateBody', () => {
  test('closing this account keeps the other, and the other way round', () => {
    expect(accountsOf(SELF, { otherId: OTHER, close: 'this' })).toEqual({
      keepId: OTHER,
      closeId: SELF,
    });
    expect(accountsOf(SELF, { otherId: OTHER, close: 'other' })).toEqual({
      keepId: SELF,
      closeId: OTHER,
    });
    expect(accountsOf(SELF, { otherId: OTHER, close: '' })).toBeUndefined();
    expect(accountsOf(SELF, { otherId: SELF, close: 'this' })).toBeUndefined();
  });

  test('a ban carries its reason code; an innocent close carries none', () => {
    expect(
      duplicateBody(SELF, draft({ close: 'this', outcome: 'ban_evasion', reasonCode: 'evasion' })),
    ).toEqual({ keep_id: OTHER, close_id: SELF, outcome: 'ban_evasion', reason_code: 'evasion' });
    expect(
      duplicateBody(SELF, draft({ close: 'other', outcome: 'innocent', reasonCode: 'evasion' })),
    ).toEqual({ keep_id: SELF, close_id: OTHER, outcome: 'innocent' });
  });

  test('nothing to send while the draft has a problem; keep and close never equal', () => {
    expect(duplicateBody(SELF, draft({ close: 'this', outcome: 'ban_evasion' }))).toBeUndefined();
    expect(duplicateBody(SELF, draft({ otherId: SELF, close: 'this', outcome: 'innocent' }))).toBe(
      undefined,
    );
  });
});

describe('what the dialog offers', () => {
  test('without the sanction options (no ban rights), only innocent', () => {
    expect(outcomesOffered(false)).toEqual(['innocent']);
    expect(outcomesOffered(true)).toEqual(['ban_evasion', 'innocent']);
  });

  test('the reasons are those the server allows for a ban', () => {
    const reason = (code: string, allowed: string[]) => ({
      code,
      category: code,
      label_key: `reason.${code}`,
      member_message_key: `sanction.${code}`,
      is_permanent: false,
      allowed_actions: allowed,
      suggestion: null,
    });
    const options = {
      reasons: [reason('harassment', ['restrict', 'ban']), reason('spam', ['restrict'])],
      durations: { restrict_hours: [], suspend_days: [] },
    } as unknown as AdminSanctionOptions;
    expect(duplicateReasons(options).map((r) => r.code)).toEqual(['harassment']);
    expect(duplicateReasons(undefined)).toEqual([]);
  });
});
