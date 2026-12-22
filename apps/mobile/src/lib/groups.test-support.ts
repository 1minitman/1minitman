import type { GroupCard } from './groups';

// MOD-12 (P-0867): synthetic group fixtures (no member data).
export const group = (n: number, over: Partial<GroupCard> = {}): GroupCard => ({
  id: `0190f0f0-0000-7000-8000-00000000a${String(n).padStart(3, '0')}`,
  name: ['Lagos Readers', 'Runners Club', 'Jollof Lovers'][n - 1] ?? `Group ${n}`,
  description: null,
  topic: 'books',
  icon_key: null,
  join_rule: 'public',
  post_rule: 'premium_plus',
  status: 'active',
  member_count: 12,
  max_members: 500,
  city_id: null,
  slug: null,
  distance_km: 3.2,
  my: null,
  ...over,
});

export const pageOf = (
  items: GroupCard[],
  over: { next_cursor?: string | null; has_more?: boolean } = {},
) => ({
  items,
  next_cursor: null,
  has_more: false,
  ...over,
});
