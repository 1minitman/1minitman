import {
  confirmMatches,
  createDeletionCalls,
  daysLeft,
  noteLength,
  requestBody,
  useDeletionDraft,
  type DeletionClient,
} from './deletion';

// Account deletion's calls and checks (MOD-16-MOB-03, P-1433). Synthetic values only.
const SCHEDULED = '2027-01-15T12:00:00.000Z';

const client = (data: unknown = { scheduled_for: SCHEDULED }) => {
  const calls: { verb: string; path: string; init?: unknown }[] = [];
  const stub: DeletionClient = {
    POST: async (path, init) => {
      calls.push({ verb: 'POST', path, init });
      return { data };
    },
    DELETE: async (path, init) => {
      calls.push({ verb: 'DELETE', path, init });
      return { data: undefined };
    },
  };
  return { stub, calls };
};

describe('requestBody', () => {
  test('each reason once, in the API order; a blank note is not sent', () => {
    expect(
      requestBody({ reasons: ['other', 'cost', 'met'], note: '   ', storyOptIn: true }),
    ).toEqual({ reasons: ['cost', 'met', 'other'], story_opt_in: true });
  });

  test('a note is trimmed and sent', () => {
    expect(requestBody({ reasons: [], note: '  moving on  ', storyOptIn: false })).toEqual({
      reasons: [],
      reason_note: 'moving on',
      story_opt_in: false,
    });
  });
});

describe('deletion calls', () => {
  test('request posts the body with the Idempotency-Key and reads scheduled_for', async () => {
    const { stub, calls } = client();
    const made = await createDeletionCalls(stub).request(
      { reasons: ['break'], note: '', storyOptIn: false },
      'key-1',
    );
    expect(made).toEqual({ scheduled_for: SCHEDULED });
    expect(calls).toEqual([
      {
        verb: 'POST',
        path: '/v1/me/deletion',
        init: {
          params: { header: { 'idempotency-key': 'key-1' } },
          body: { reasons: ['break'], story_opt_in: false },
        },
      },
    ]);
  });

  test('request refuses an answer without a date (the contract is read)', async () => {
    const { stub } = client({});
    await expect(
      createDeletionCalls(stub).request({ reasons: [], note: '', storyOptIn: false }, 'k'),
    ).rejects.toThrow();
  });

  test('keep deletes the scheduled deletion', async () => {
    const { stub, calls } = client();
    await createDeletionCalls(stub).keep();
    expect(calls).toEqual([{ verb: 'DELETE', path: '/v1/me/deletion', init: undefined }]);
  });
});

describe('checks', () => {
  test.each([
    ['DELETE', true],
    ['delete', true],
    ['  Delete ', true],
    ['DELET', false],
    ['DELETE ME', false],
    ['', false],
  ])('confirmMatches(%j) is %s', (typed, expected) => {
    expect(confirmMatches(typed)).toBe(expected);
  });

  test('noteLength counts code points, as the API does', () => {
    expect(noteLength('ab')).toBe(2);
    expect(noteLength('👋🏽')).toBe(2);
  });

  test('daysLeft rounds up to whole days and never goes below 0', () => {
    const at = Date.parse(SCHEDULED);
    const day = 86_400_000;
    expect(daysLeft(SCHEDULED, at - 14 * day)).toBe(14);
    expect(daysLeft(SCHEDULED, at - 13 * day - 1)).toBe(14);
    expect(daysLeft(SCHEDULED, at - 1)).toBe(1);
    expect(daysLeft(SCHEDULED, at)).toBe(0);
    expect(daysLeft(SCHEDULED, at + day)).toBe(0);
  });
});

describe('the draft', () => {
  test('keeps AS2 answers and clears them', () => {
    useDeletionDraft.getState().setDraft({ reasons: ['met'], note: 'n', storyOptIn: true });
    expect(useDeletionDraft.getState().draft.reasons).toEqual(['met']);
    useDeletionDraft.getState().clear();
    expect(useDeletionDraft.getState().draft).toEqual({
      reasons: [],
      note: '',
      storyOptIn: false,
    });
  });

  test('AS3 success holds the date and drops the draft; Close lets go of it', () => {
    useDeletionDraft.getState().setDraft({ reasons: ['met'], note: 'n', storyOptIn: true });
    useDeletionDraft.getState().scheduled('2027-01-15T12:00:00.000Z');
    expect(useDeletionDraft.getState().draft.reasons).toEqual([]);
    expect(useDeletionDraft.getState().scheduledFor).toBe('2027-01-15T12:00:00.000Z');
    useDeletionDraft.getState().closed();
    expect(useDeletionDraft.getState().scheduledFor).toBeNull();
  });
});
