import {
  createGroupRoomCalls,
  groupMessages,
  groupUnavailable,
  newestGroupFromOthers,
  postBlock,
  withGroupDeleted,
  withGroupMessage,
  withGroupReactions,
  withoutMyReaction,
  type GroupMessagesData,
  type GroupRoomClient,
} from './group-room';
import { GID, ME, OTHER, detail, gmsg, membership, messagesPage } from './group-room.test-support';

// MOD-12-MOB-03 (P-0868): the room's calls, cache changes and who may post.
const fake = () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(),
    PUT: jest.fn(),
    DELETE: jest.fn(),
  };
  return { client, calls: createGroupRoomCalls(client as unknown as GroupRoomClient) };
};
const data = (...pages: ReturnType<typeof messagesPage>[]): GroupMessagesData => ({
  pages,
  pageParams: pages.map(() => null),
});

describe('group room calls', () => {
  it('reads the group, a page by cursor and the pinned strip', async () => {
    const { client, calls } = fake();
    client.GET.mockResolvedValueOnce({ data: detail() });
    await expect(calls.detail(GID)).resolves.toMatchObject({ id: GID });
    expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}', {
      params: { path: { id: GID } },
    });
    client.GET.mockResolvedValueOnce({ data: messagesPage([gmsg(1, OTHER)]) });
    await calls.messages(GID, 'c2');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}/messages', {
      params: { path: { id: GID }, query: { cursor: 'c2' } },
    });
    client.GET.mockResolvedValueOnce({ data: messagesPage([]) });
    await calls.messages(GID, null);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}/messages', {
      params: { path: { id: GID } },
    });
    client.GET.mockResolvedValueOnce({ data: { items: [gmsg(2, OTHER, { is_pinned: true })] } });
    await expect(calls.pinned(GID)).resolves.toHaveLength(1);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}/pinned', {
      params: { path: { id: GID } },
    });
  });

  it('sends with the client id, a reply only when there is one, and answers the stored message', async () => {
    const { client, calls } = fake();
    client.POST.mockResolvedValue({ data: { message: gmsg(3, ME), replayed: false } });
    await expect(
      calls.send(GID, { clientMsgId: gmsg(9, ME).id, body: 'Hi', replyTo: null }),
    ).resolves.toMatchObject({ id: gmsg(3, ME).id });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/groups/{id}/messages', {
      params: { path: { id: GID } },
      body: { client_msg_id: gmsg(9, ME).id, body: 'Hi' },
    });
    await calls.send(GID, { clientMsgId: gmsg(9, ME).id, body: 'Hi', replyTo: gmsg(1, OTHER).id });
    expect(client.POST.mock.calls.at(-1)![1].body).toEqual({
      client_msg_id: gmsg(9, ME).id,
      body: 'Hi',
      reply_to_id: gmsg(1, OTHER).id,
    });
  });

  it('deletes, reacts, unreacts, reads and joins on the group and message paths', async () => {
    const { client, calls } = fake();
    const at = { path: { id: GID, messageId: gmsg(1, OTHER).id } };
    client.DELETE.mockResolvedValue({});
    await calls.remove(GID, gmsg(1, OTHER).id);
    expect(client.DELETE).toHaveBeenLastCalledWith('/v1/groups/{id}/messages/{messageId}', {
      params: at,
    });
    client.PUT.mockResolvedValue({
      data: { message_id: gmsg(1, OTHER).id, reactions: [{ emoji: '👍', count: 1, mine: true }] },
    });
    await calls.react(GID, gmsg(1, OTHER).id, '👍');
    expect(client.PUT).toHaveBeenLastCalledWith('/v1/groups/{id}/messages/{messageId}/reaction', {
      params: at,
      body: { emoji: '👍' },
    });
    await calls.unreact(GID, gmsg(1, OTHER).id);
    expect(client.DELETE).toHaveBeenLastCalledWith(
      '/v1/groups/{id}/messages/{messageId}/reaction',
      { params: at },
    );
    client.POST.mockResolvedValue({ data: membership({ status: 'pending_approval' }) });
    await calls.read(GID, gmsg(1, OTHER).id);
    expect(client.POST).toHaveBeenLastCalledWith('/v1/groups/{id}/read', {
      params: { path: { id: GID } },
      body: { last_read_message_id: gmsg(1, OTHER).id },
    });
    await expect(calls.join(GID)).resolves.toMatchObject({ status: 'pending_approval' });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/groups/{id}/join', {
      params: { path: { id: GID } },
    });
  });
});

describe('the room cache', () => {
  it('lists each message once; a new one goes on top once; a deleted one keeps its place, empty', () => {
    const two = data(
      messagesPage([gmsg(3, OTHER), gmsg(2, ME)]),
      messagesPage([gmsg(2, ME), gmsg(1, OTHER)]),
    );
    expect(groupMessages(two).map((item) => item.id)).toEqual(
      [3, 2, 1].map((n) => gmsg(n, OTHER).id),
    );
    const added = withGroupMessage(two, gmsg(4, OTHER));
    expect(groupMessages(added)[0]!.id).toBe(gmsg(4, OTHER).id);
    expect(withGroupMessage(added, gmsg(4, OTHER))).toBe(added);
    expect(withGroupMessage(undefined, gmsg(4, OTHER))).toBeUndefined();
    const reacted = withGroupReactions(two, gmsg(3, OTHER).id, [{ emoji: '👍', count: 2 }]);
    const gone = withGroupDeleted(reacted, gmsg(3, OTHER).id, '2026-12-23T12:00:00.000Z');
    expect(groupMessages(gone)[0]).toMatchObject({
      body: null,
      reactions: [],
      deleted_at: '2026-12-23T12:00:00.000Z',
    });
  });

  it("a reaction summary keeps which is the viewer's unless the change says", () => {
    const start = data(
      messagesPage([gmsg(1, OTHER, { reactions: [{ emoji: '👍', count: 1, mine: true }] })]),
    );
    // The socket's summary (no reactor ids): '👍' stays the viewer's, '🎉' is not.
    const summary = withGroupReactions(start, gmsg(1, OTHER).id, [
      { emoji: '👍', count: 2 },
      { emoji: '🎉', count: 1 },
    ]);
    expect(groupMessages(summary)[0]!.reactions).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '🎉', count: 1, mine: false },
    ]);
    // The viewer's own change says which is theirs.
    const own = withGroupReactions(summary, gmsg(1, OTHER).id, [
      { emoji: '👍', count: 1, mine: false },
      { emoji: '🎉', count: 2, mine: true },
    ]);
    expect(groupMessages(own)[0]!.reactions.map((r) => r.mine)).toEqual([false, true]);
    // Removing the viewer's: one fewer, or gone at zero.
    const fewer = withoutMyReaction(own, gmsg(1, OTHER).id);
    expect(groupMessages(fewer)[0]!.reactions).toEqual([
      { emoji: '👍', count: 1, mine: false },
      { emoji: '🎉', count: 1, mine: false },
    ]);
    const single = data(
      messagesPage([gmsg(1, OTHER, { reactions: [{ emoji: '👍', count: 1, mine: true }] })]),
    );
    expect(groupMessages(withoutMyReaction(single, gmsg(1, OTHER).id))[0]!.reactions).toEqual([]);
  });

  it("the read position moves to the newest message that is not the viewer's", () => {
    expect(newestGroupFromOthers([gmsg(3, ME), gmsg(2, null), gmsg(1, OTHER)], ME)).toEqual(
      gmsg(2, null),
    );
    expect(newestGroupFromOthers([gmsg(3, ME)], ME)).toBeNull();
  });
});

describe('who may post (rule 10)', () => {
  const post = { 'groups.post': true };
  it('an active member with groups.post in a premium_plus group; else the reason', () => {
    expect(postBlock(detail(), post)).toBeNull();
    expect(postBlock(detail(), {})).toBe('needs_premium');
    // P-1013 (TRX-789) M8: entitlements not read yet are unknown, not "needs Premium".
    expect(postBlock(detail(), undefined)).toBe('entitlements_unknown');
    expect(postBlock(undefined, post)).toBe('not_member');
    expect(postBlock(detail({ my: null }), post)).toBe('not_member');
    expect(postBlock(detail({ my: membership({ status: 'pending_approval' }) }), post)).toBe(
      'not_member',
    );
    expect(postBlock(detail({ status: 'paused' }), post)).toBe('paused');
  });

  it('an admins group: the owner and admins with groups.post; members never (P-1307, as P-1304)', () => {
    const admins = (role: 'owner' | 'admin' | 'member') =>
      detail({ post_rule: 'admins', my: membership({ role }) });
    expect(postBlock(admins('owner'), post)).toBeNull();
    expect(postBlock(admins('admin'), post)).toBeNull();
    // A lapsed owner or admin (no groups.post): the upsell, not a composer the API refuses.
    expect(postBlock(admins('owner'), {})).toBe('needs_premium');
    expect(postBlock(admins('admin'), {})).toBe('needs_premium');
    // Entitlements not read yet: loading or Retry, never the upsell (P-1013 M8).
    expect(postBlock(admins('owner'), undefined)).toBe('entitlements_unknown');
    // A member is refused for the role whatever their plan.
    expect(postBlock(admins('member'), post)).toBe('admins_only');
    expect(postBlock(admins('member'), {})).toBe('admins_only');
  });
});

describe('a group that is not available (P-1013 M6)', () => {
  it('not_found and feature_disabled cannot be retried; anything else can', () => {
    expect(groupUnavailable('not_found')).toBe(true);
    expect(groupUnavailable('feature_disabled')).toBe(true);
    expect(groupUnavailable('dependency_unavailable')).toBe(false);
    expect(groupUnavailable('internal')).toBe(false);
  });
});
