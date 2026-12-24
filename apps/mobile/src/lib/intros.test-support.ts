import type { IntroMessage, IntroSession } from './intros';

// Fixtures for the intro tests (P-0812): synthetic ids only.
export const SID = '0190f0f0-0000-7000-8000-0000000000e1';
export const ME = '0190f0f0-0000-7000-8000-0000000000d0';
export const OTHER = '0190f0f0-0000-7000-8000-0000000000d1';
export const NOW = Date.parse('2026-12-22T12:00:00.000Z');

export const sessionFixture = (over: Partial<IntroSession> = {}): IntroSession => ({
  id: SID,
  match_id: '0190f0f0-0000-7000-8000-0000000000a9',
  status: 'live',
  my_opened_at: '2026-12-22T11:59:00.000Z',
  other_opened_at: '2026-12-22T11:59:30.000Z',
  started_at: '2026-12-22T11:59:30.000Z',
  ends_at: '2026-12-22T12:00:30.000Z',
  duration_s: 60,
  untimed: false,
  expires_at: '2026-12-23T11:00:00.000Z',
  decide_by: null,
  outcome: null,
  messages: [],
  ...over,
});
export const message = (sender: string, body: string): IntroMessage => ({
  id: `0190f0f0-0000-7000-8000-00000000f${sender === ME ? '0' : '1'}01`,
  intro_session_id: SID,
  sender_id: sender,
  kind: 'text',
  body,
  media_id: null,
  duration_ms: null,
  url: null,
  url_expires_at: null,
  created_at: '2026-12-22T12:00:00.000Z',
});
