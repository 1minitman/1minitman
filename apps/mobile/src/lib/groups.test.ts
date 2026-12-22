import { createGroupsCalls, groupsKey, unreadLabel } from './groups';
import { group, pageOf } from './groups.test-support';

// MOD-12 (P-0867): the groups list call and its helpers.
describe('groups calls', () => {
  const GET = jest.fn();
  const calls = createGroupsCalls({ GET });
  beforeEach(() => GET.mockReset());

  it('mine, nearby, search and topic go as the query; the cursor for the next page', async () => {
    GET.mockResolvedValue({ data: pageOf([group(1)]) });
    await calls.list({ mine: true });
    expect(GET).toHaveBeenLastCalledWith('/v1/groups', { params: { query: { mine: 'true' } } });
    await calls.list({ near: true, topic: 'music' }, 'c2');
    expect(GET).toHaveBeenLastCalledWith('/v1/groups', {
      params: { query: { near: 'true', topic: 'music', cursor: 'c2' } },
    });
    await calls.list({ q: 'read' });
    expect(GET).toHaveBeenLastCalledWith('/v1/groups', { params: { query: { q: 'read' } } });
  });

  it('refuses a page not of the contract’s shape', async () => {
    GET.mockResolvedValue({ data: pageOf([{ ...group(1), topic: 'gaming' as never }]) });
    await expect(calls.list({ near: true })).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('helpers', () => {
  it('each list has its own key', () => {
    expect(groupsKey({ mine: true })).not.toEqual(groupsKey({ near: true }));
    expect(groupsKey({ q: 'a' })).not.toEqual(groupsKey({ q: 'b' }));
    expect(groupsKey({ near: true, topic: 'food' })).not.toEqual(groupsKey({ near: true }));
  });

  it('unread past 99 reads 99+', () => {
    expect(unreadLabel(99)).toBe('99');
    expect(unreadLabel(100)).toBe('99+');
  });
});
