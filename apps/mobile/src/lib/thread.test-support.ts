import type { Message, ThreadData, ThreadPage } from './thread';

// MOD-08-MOB-03 (P-0813): synthetic thread fixtures (no member data).
export const CID = '0190f0f0-0000-7000-8000-00000000c001';
export const ME = '0190f0f0-0000-7000-8000-0000000000e1';
export const OTHER = '0190f0f0-0000-7000-8000-0000000000e2';
export const NOW = Date.parse('2026-12-22T12:00:00.000Z');

/** Message `n`: ids sort with n; times a minute apart, ending at NOW. */
export const msg = (n: number, sender: string | null, over: Partial<Message> = {}): Message => ({
  id: `0190f0f0-0000-7000-8000-0000000f${String(n).padStart(4, '0')}`,
  conversation_id: CID,
  sender_id: sender,
  kind: 'text',
  body: `Message ${n}`,
  reply_to_id: null,
  effect_key: null,
  meetup_id: null,
  safety_verdict: 'clean',
  safety_flags: [],
  attachments: [],
  reactions: [],
  created_at: new Date(NOW - (10 - n) * 60_000).toISOString(),
  deleted_at: null,
  ...over,
});

export const pageOf = (items: Message[], over: Partial<ThreadPage> = {}): ThreadPage => ({
  participant: {
    conversation_id: CID,
    state: 'open',
    muted: false,
    archived: false,
    send_read_receipts: null,
    read_only_reason: null,
    unread_count: 0,
    last_read_message_id: null,
  },
  match_id: null,
  other: null,
  items,
  next_before: null,
  read_watermark: null,
  ...over,
});

export const dataOf = (...pages: ThreadPage[]): ThreadData => ({
  pages,
  pageParams: pages.map((_, at) => (at === 0 ? null : `c${at}`)),
});
