import { changedSets, createEnrichCalls, matchesQuery, toggleAnswer } from './enrich';

// MOD-04-MOB-04 (P-0924): P1 and P2's calls and answer rules.
const single = { multi_select: false, max_select: null };
const upTo2 = { multi_select: true, max_select: 2 };
const QUIET = new Set(['pnts']);

test('the industries are read page by page; P1 reads its questions and answers; a save names sets', async () => {
  const GET = jest
    .fn()
    .mockResolvedValueOnce({
      data: {
        type: 'industries',
        items: [{ id: 1, slug: 'tech', label_key: 'ind.tech' }],
        has_more: true,
        next_cursor: 'c2',
        prev_cursor: null,
      },
    })
    .mockResolvedValueOnce({
      data: {
        type: 'industries',
        items: [{ id: 2, slug: 'law', label_key: 'ind.law' }],
        has_more: false,
        next_cursor: null,
        prev_cursor: null,
      },
    })
    .mockResolvedValueOnce({
      data: {
        items: [
          {
            key: 'drink',
            label_key: 'opt.drink',
            question_key: 'q.drink',
            multi_select: false,
            max_select: null,
            premium_only: true,
          },
        ],
      },
    })
    .mockResolvedValueOnce({ data: { answers: { drink: ['never'] }, profile_strength: 40 } });
  const PUT = jest
    .fn()
    .mockResolvedValue({ data: { answers: { drink: ['social'] }, profile_strength: 45 } });
  const calls = createEnrichCalls({ GET, PUT });
  expect((await calls.industries()).map((industry) => industry.slug)).toEqual(['tech', 'law']);
  expect(GET).toHaveBeenNthCalledWith(2, '/v1/options/{type}', {
    params: { path: { type: 'industries' }, query: { cursor: 'c2' } },
  });
  expect((await calls.profileSets())[0]?.premium_only).toBe(true);
  expect(GET).toHaveBeenNthCalledWith(3, '/v1/me/profile-sets');
  expect((await calls.answers()).answers).toEqual({ drink: ['never'] });
  expect(GET).toHaveBeenNthCalledWith(4, '/v1/me/answers');
  expect((await calls.saveAnswers({ drink: ['social'] })).profile_strength).toBe(45);
  expect(PUT).toHaveBeenCalledWith('/v1/me/answers', { body: { answers: { drink: ['social'] } } });
});

test('a single-select question takes one option; tapped again, none', () => {
  expect(toggleAnswer(single, [], 'a', QUIET)).toEqual(['a']);
  expect(toggleAnswer(single, ['a'], 'b', QUIET)).toEqual(['b']);
  expect(toggleAnswer(single, ['a'], 'a', QUIET)).toEqual([]);
});

test('a multi-select question holds up to its max; "prefer not to say" stands alone', () => {
  expect(toggleAnswer(upTo2, ['a'], 'b', QUIET)).toEqual(['a', 'b']);
  expect(toggleAnswer(upTo2, ['a', 'b'], 'c', QUIET)).toEqual(['a', 'b']);
  expect(toggleAnswer(upTo2, ['a', 'b'], 'pnts', QUIET)).toEqual(['pnts']);
  expect(toggleAnswer(upTo2, ['pnts'], 'a', QUIET)).toEqual(['a']);
  expect(toggleAnswer({ multi_select: true, max_select: null }, ['a', 'b'], 'c', QUIET)).toEqual([
    'a',
    'b',
    'c',
  ]);
});

test('only the questions whose answer changed are sent', () => {
  const saved = { drink: ['never'], diet: ['vegan'], sleep: ['early'] };
  expect(
    changedSets(saved, { drink: ['never'], diet: ['any'], sleep: [], kids: ['want'] }),
  ).toEqual({ diet: ['any'], sleep: [], kids: ['want'] });
  expect(changedSets(saved, { drink: ['never'] })).toEqual({});
  expect(changedSets({ traits: ['a', 'b'] }, { traits: ['b', 'a'] })).toEqual({});
  expect(changedSets({ traits: ['a', 'b'] }, { traits: ['a', 'c'] })).toEqual({
    traits: ['a', 'c'],
  });
});

test('an industry search matches its name without case', () => {
  expect(matchesQuery('Technology', ' tech ')).toBe(true);
  expect(matchesQuery('Law', 'tech')).toBe(false);
});
