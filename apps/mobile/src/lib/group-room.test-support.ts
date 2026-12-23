import type { GroupDetail, GroupMembership, GroupMessage } from './group-room';

// MOD-12-MOB-03 (P-0868): synthetic group-room fixtures (no member data).
export const GID = '0190f0f0-0000-7000-8000-00000000a001';
export const ME = '0190f0f0-0000-7000-8000-00000000b001';
export const OTHER = '0190f0f0-0000-7000-8000-00000000b002';
export const NOW = Date.parse('2026-12-23T12:00:00.000Z');

export const membership = (over: Partial<GroupMembership> = {}): GroupMembership => ({
  status: 'active',
  role: 'member',
  muted: false,
  unread_count: 2,
  last_read_at: null,
  joined_at: '2026-12-01T10:00:00.000Z',
  requested_at: null,
  ...over,
});

export const detail = (over: Partial<GroupDetail> = {}): GroupDetail => ({
  id: GID,
  name: 'Lagos Readers',
  description: 'Books, monthly.',
  topic: 'books',
  icon_key: null,
  join_rule: 'public',
  post_rule: 'premium_plus',
  status: 'active',
  member_count: 12,
  max_members: 500,
  city_id: null,
  slug: null,
  distance_km: null,
  my: membership(),
  owner_id: OTHER,
  rules: [{ position: 1, text: 'Be kind.' }],
  review_note_key: null,
  rename_requested_at: null,
  created_at: '2026-11-01T10:00:00.000Z',
  updated_at: '2026-11-01T10:00:00.000Z',
  ...over,
});

export const gmsg = (
  n: number,
  sender: string | null,
  over: Partial<GroupMessage> = {},
): GroupMessage => ({
  id: `0190f0f0-0000-7000-8000-00000000c${String(n).padStart(3, '0')}`,
  group_id: GID,
  sender_id: sender,
  sender_nickname: sender === ME ? 'Me' : sender === null ? null : 'Amaka',
  sender_photo_url: null,
  kind: sender === null ? 'system' : 'text',
  body: sender === null ? null : `Message ${n}`,
  reply_to_id: null,
  meetup_id: null,
  is_pinned: false,
  reactions: [],
  created_at: new Date(NOW - (100 - n) * 60_000).toISOString(),
  deleted_at: null,
  ...over,
});

export const messagesPage = (
  items: GroupMessage[],
  over: { next_cursor?: string | null; has_more?: boolean } = {},
) => ({ items, next_cursor: null, has_more: false, ...over });
