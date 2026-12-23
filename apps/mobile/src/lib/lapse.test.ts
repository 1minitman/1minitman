import {
  createLapseCalls,
  keepableMedia,
  lapseCounts,
  openConversations,
  startingChoice,
  type LapseClient,
} from './lapse';
import { chat, lapse, slot } from './lapse.test-support';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// MOD-10-MOB-04 (P-0898): BL6's calls and rules.
const MEDIA = [
  slot(3),
  slot(1, { is_main: true }),
  slot(2),
  slot(4, { kind: 'clip' }),
  slot(5, { kind: 'clip' }),
  slot(6, { status: 'deleted' }),
  slot(7, { kind: 'voice_prompt' as never }),
];

test('the view and the save on their paths', async () => {
  const client = {
    GET: jest.fn(async () => ({ data: lapse() })),
    PUT: jest.fn(async () => ({
      data: {
        subscription_id: lapse().subscription_id,
        to_role: 'ACTIVE',
        kept_media_ids: [slot(1).media_id],
        kept_conversation_ids: [],
        hide_until: '2027-01-29T12:00:00.000Z',
        saved_at: '2026-12-23T12:00:00.000Z',
      },
    })),
  };
  const calls = createLapseCalls(client as unknown as LapseClient);
  await expect(calls.view()).resolves.toMatchObject({ to_role: 'ACTIVE' });
  expect(client.GET).toHaveBeenCalledWith('/v1/me/lapse-choices');
  await calls.save([slot(1).media_id], [chat(1).conversation_id]);
  expect(client.PUT).toHaveBeenCalledWith('/v1/me/lapse-choices', {
    body: { kept_media_ids: [slot(1).media_id], kept_conversation_ids: [chat(1).conversation_id] },
  });
});

test('keepable media: active photos and clips by position; open chats, most recent first', () => {
  expect(keepableMedia(MEDIA).map((s) => s.position)).toEqual([1, 2, 3, 4, 5]);
  const rows = [
    chat(3),
    chat(1),
    chat(2, { state: 'read_only' }),
    chat(4, { last_message_at: null }),
  ];
  expect(openConversations(rows).map((r) => r.other_nickname)).toEqual([
    'Member 1',
    'Member 3',
    'Member 4',
  ]);
});

test('defaults: the main photo, then by position up to each limit, the most recent chats', () => {
  const start = startingChoice(lapse(), MEDIA, [chat(3), chat(1), chat(2)]);
  expect(start.media).toEqual([slot(1).media_id, slot(2).media_id, slot(4).media_id]);
  expect(start.conversations).toEqual([chat(1).conversation_id, chat(2).conversation_id]);
  // No limit keeps them all.
  const all = startingChoice(
    lapse({ limits: { photos: null, clips: null, conversations: null } }),
    MEDIA,
    [chat(1)],
  );
  expect(all.media).toHaveLength(5);
  expect(all.conversations).toHaveLength(1);
});

test('a saved choice starts as it was saved', () => {
  const saved = lapse({
    choice: {
      subscription_id: lapse().subscription_id,
      to_role: 'ACTIVE',
      kept_media_ids: [slot(3).media_id],
      kept_conversation_ids: [chat(2).conversation_id],
      hide_until: '2027-01-29T12:00:00.000Z',
      saved_at: '2026-12-23T12:00:00.000Z',
    },
  });
  expect(startingChoice(saved, MEDIA, [chat(1)])).toEqual({
    media: [slot(3).media_id],
    conversations: [chat(2).conversation_id],
  });
});

test('counts against each limit; one over is not saveable; null is no limit', () => {
  const kept = {
    media: [slot(1).media_id, slot(2).media_id, slot(4).media_id],
    conversations: ['x', 'y'],
  };
  expect(lapseCounts(lapse().limits, MEDIA, kept)).toEqual({
    photos: 2,
    clips: 1,
    conversations: 2,
    fits: true,
  });
  expect(
    lapseCounts(lapse().limits, MEDIA, { ...kept, media: [...kept.media, slot(3).media_id] }).fits,
  ).toBe(false);
  expect(
    lapseCounts(lapse().limits, MEDIA, { ...kept, media: [...kept.media, slot(5).media_id] }).fits,
  ).toBe(false);
  expect(lapseCounts(lapse().limits, MEDIA, { ...kept, conversations: ['x', 'y', 'z'] }).fits).toBe(
    false,
  );
  expect(
    lapseCounts({ photos: null, clips: null, conversations: null }, MEDIA, {
      media: keepableMedia(MEDIA).map((s) => s.media_id),
      conversations: ['x', 'y', 'z'],
    }).fits,
  ).toBe(true);
});
