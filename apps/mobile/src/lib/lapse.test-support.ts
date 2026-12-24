import type { ConversationRow } from './chats';
import type { LapseView } from './lapse';
import type { Me } from './settings';

// MOD-10-MOB-04 (P-0898): synthetic BL6 fixtures (no member data).
type Slot = Me['media'][number];
export const AT = '2026-12-30T12:00:00.000Z';

export const slot = (n: number, over: Partial<Slot> = {}): Slot =>
  ({
    media_id: `0190f0f0-0000-7000-8000-0000000d0${String(n).padStart(3, '0')}`,
    kind: 'photo',
    position: n,
    is_main: false,
    status: 'active',
    face_match: 'match',
    moderation_status: 'approved',
    hidden_reason: null,
    url: null,
    url_expires_at: null,
    ...over,
  }) as Slot;

export const chat = (n: number, over: Partial<ConversationRow> = {}): ConversationRow => ({
  conversation_id: `0190f0f0-0000-7000-8000-0000000e0${String(n).padStart(3, '0')}`,
  kind: 'match',
  state: 'open',
  match_id: null,
  other_user_id: `0190f0f0-0000-7000-8000-0000000f0${String(n).padStart(3, '0')}`,
  other_nickname: `Member ${n}`,
  other_photo_url: null,
  last_message_at: new Date(Date.parse(AT) - n * 3_600_000).toISOString(),
  last_message_preview: null,
  unread_count: 0,
  holds_slot: true,
  muted: false,
  read_only_reason: null,
  ...over,
});

export const lapse = (over: Partial<LapseView> = {}): LapseView => ({
  subscription_id: '0190f0f0-0000-7000-8000-0000000000c1',
  lapse_at: AT,
  to_role: 'ACTIVE',
  limits: { photos: 2, clips: 1, conversations: 2 },
  choice: null,
  hide_until: '2027-01-29T12:00:00.000Z',
  ...over,
});
