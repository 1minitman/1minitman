import { DEFAULT_LIKES_FILTER, createLikesCalls, filteredCount, likesKey } from './likes';

// MOD-07-MOB-06 (P-0679): the likes calls.
describe('likes calls', () => {
  test('a page by direction and cursor, and the summary', async () => {
    const page = { items: [], count: 0, next_cursor: null, has_more: false };
    const summary = { new_likes: 2, counts: { like: 1, somewhat: 1, direct: 0 } };
    const GET = jest
      .fn()
      .mockResolvedValueOnce({ data: page })
      .mockResolvedValueOnce({ data: page })
      .mockResolvedValueOnce({ data: summary });
    const calls = createLikesCalls({ GET, PUT: jest.fn() });
    expect(await calls.page('received')).toEqual(page);
    expect(GET).toHaveBeenCalledWith('/v1/likes', { params: { query: { direction: 'received' } } });
    await calls.page('sent', 'c2');
    expect(GET).toHaveBeenLastCalledWith('/v1/likes', {
      params: { query: { direction: 'sent', cursor: 'c2' } },
    });
    expect(await calls.summary()).toMatchObject({ new_likes: 2 });
    expect(GET).toHaveBeenLastCalledWith('/v1/likes/summary');
  });

  test('D7F: the received likes read with the filter; sent never; the filter saved (P-0909)', async () => {
    const page = { items: [], count: 0, next_cursor: null, has_more: false };
    const GET = jest.fn(async () => ({ data: page }));
    const PUT = jest.fn(async () => ({ data: { sort: 'near', kinds: ['like', 'direct'] } }));
    const calls = createLikesCalls({ GET, PUT });
    const filter = { sort: 'near' as const, kinds: ['like' as const, 'direct' as const] };
    await calls.page('received', 'c3', filter);
    expect(GET).toHaveBeenLastCalledWith('/v1/likes', {
      params: {
        query: { direction: 'received', cursor: 'c3', sort: 'near', kinds: 'like,direct' },
      },
    });
    await calls.page('sent', undefined, filter);
    expect(GET).toHaveBeenLastCalledWith('/v1/likes', { params: { query: { direction: 'sent' } } });
    await expect(calls.saveFilter(filter)).resolves.toEqual(filter);
    expect(PUT).toHaveBeenCalledWith('/v1/me/likes-filter', { body: filter });
  });

  test('the defaults, the cache key per filter and the count of the chosen kinds', () => {
    expect(DEFAULT_LIKES_FILTER).toEqual({ sort: 'new', kinds: ['like', 'somewhat', 'direct'] });
    expect(likesKey('received')).not.toEqual(likesKey('received', DEFAULT_LIKES_FILTER));
    const summary = { new_likes: 0, counts: { like: 4, somewhat: 2, direct: 1 } };
    expect(filteredCount(summary, ['like', 'direct'])).toBe(5);
    expect(filteredCount(undefined, ['like'])).toBe(0);
  });
});
