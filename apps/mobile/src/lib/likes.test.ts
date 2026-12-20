import { createLikesCalls } from './likes';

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
    const calls = createLikesCalls({ GET });
    expect(await calls.page('received')).toEqual(page);
    expect(GET).toHaveBeenCalledWith('/v1/likes', { params: { query: { direction: 'received' } } });
    await calls.page('sent', 'c2');
    expect(GET).toHaveBeenLastCalledWith('/v1/likes', {
      params: { query: { direction: 'sent', cursor: 'c2' } },
    });
    expect(await calls.summary()).toMatchObject({ new_likes: 2 });
    expect(GET).toHaveBeenLastCalledWith('/v1/likes/summary');
  });
});
