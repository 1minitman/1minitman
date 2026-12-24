import type { InboxRequest } from './requests';

// MOD-08-MOB-06 (P-0815): synthetic request fixtures (no member data).
export const NOW = Date.parse('2026-12-22T12:00:00.000Z');
export const SENDER = '0190f0f0-0000-7000-8000-0000000000d1';

export const inbox = (n: number, over: Partial<InboxRequest> = {}): InboxRequest => ({
  id: `0190f0f0-0000-7000-8000-00000000f00${n}`,
  conversation_id: `0190f0f0-0000-7000-8000-00000000c00${n}`,
  kind: 'direct_spec',
  status: 'pending',
  note: `Note ${n}`,
  prompt_answer_id: null,
  is_cross_border: false,
  created_at: '2026-12-21T12:00:00.000Z',
  expires_at: new Date(NOW + 3 * 86_400_000 - 60_000).toISOString(),
  sender: {
    user_id: SENDER,
    nickname: ['Amaka', 'Bisi', 'Chidi'][n - 1] ?? 'Dayo',
    age: 27,
    is_verified: true,
    photo_url: null,
    distance_band: null,
    shared_specs: [],
    active_now: false,
  },
  ...over,
});

export const pageOf = (
  items: InboxRequest[],
  over: { has_more?: boolean; next_cursor?: string | null } = {},
) => ({
  items,
  next_cursor: null,
  has_more: false,
  ...over,
});
