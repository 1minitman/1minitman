import { createGroupAboutCalls, roleTag, type GroupAboutClient } from './group-about';
import { GID, ME, OTHER, membership } from './group-room.test-support';

// MOD-12-MOB-04 (P-0869): D13A's calls.
const fake = () => {
  const client = { GET: jest.fn(), POST: jest.fn(), PUT: jest.fn() };
  return { client, calls: createGroupAboutCalls(client as unknown as GroupAboutClient) };
};
const page = (items: unknown[]) => ({ items, next_cursor: null, has_more: false });
const PERSON = {
  user_id: OTHER,
  nickname: 'Amaka',
  photo_url: null,
  role: 'admin',
  status: 'active',
  joined_at: '2026-12-01T10:00:00.000Z',
  requested_at: null,
};

test('members by cursor; mute; leave', async () => {
  const { client, calls } = fake();
  client.GET.mockResolvedValue({ data: page([PERSON]) });
  await expect(calls.members(GID, 'c2')).resolves.toMatchObject({ items: [PERSON] });
  expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}/members', {
    params: { path: { id: GID }, query: { cursor: 'c2' } },
  });
  await calls.members(GID);
  expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/{id}/members', {
    params: { path: { id: GID } },
  });
  client.PUT.mockResolvedValue({ data: membership({ muted: true }) });
  await expect(calls.mute(GID, true)).resolves.toMatchObject({ muted: true });
  expect(client.PUT).toHaveBeenLastCalledWith('/v1/groups/{id}/mute', {
    params: { path: { id: GID } },
    body: { muted: true },
  });
  client.POST.mockResolvedValue({});
  await calls.leave(GID);
  expect(client.POST).toHaveBeenLastCalledWith('/v1/groups/{id}/leave', {
    params: { path: { id: GID } },
  });
});

test('invite candidates by search and cursor; invites answer who was invited and who skipped', async () => {
  const { client, calls } = fake();
  client.GET.mockResolvedValue({
    data: page([{ user_id: OTHER, nickname: null, photo_url: null }]),
  });
  await calls.candidates('am', 'c3');
  expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/invite-candidates', {
    params: { query: { q: 'am', cursor: 'c3' } },
  });
  await calls.candidates('');
  expect(client.GET).toHaveBeenLastCalledWith('/v1/groups/invite-candidates', {
    params: { query: {} },
  });
  client.POST.mockResolvedValue({
    data: { created: [], skipped: [{ user_id: ME, reason: 'already_member' }] },
  });
  await expect(calls.invite(GID, [ME, OTHER])).resolves.toEqual({
    created: [],
    skipped: [{ user_id: ME, reason: 'already_member' }],
  });
  expect(client.POST).toHaveBeenLastCalledWith('/v1/groups/{id}/invites', {
    params: { path: { id: GID } },
    body: { invitee_ids: [ME, OTHER] },
  });
});

test('only the owner and admins carry a role tag', () => {
  expect(roleTag('owner')).toBe('owner');
  expect(roleTag('admin')).toBe('admin');
  expect(roleTag('member')).toBeNull();
});
