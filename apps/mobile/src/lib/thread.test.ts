import {
  createThreadCalls,
  mayBeProcessing,
  newestFromOthers,
  reactionCounts,
  seenMessageId,
  threadMessages,
  withDeleted,
  withMessage,
  withReaction,
  withWatermark,
} from './thread';
import { CID, ME, NOW, OTHER, dataOf, msg, pageOf } from './thread.test-support';

// MOD-08-MOB-03 (P-0813): the thread calls against a stand-in client, and the cache updates.
describe('thread calls', () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(),
    PUT: jest.fn(),
    PATCH: jest.fn(),
    DELETE: jest.fn(),
  };
  const calls = createThreadCalls(client);
  const at = (id: string) => ({ path: { id } });
  beforeEach(() => Object.values(client).forEach((call) => call.mockReset()));

  it('reads a page, and an older one with `before`', async () => {
    client.GET.mockResolvedValue({ data: pageOf([msg(1, OTHER)], { next_before: 'b1' }) });
    await expect(calls.page(CID)).resolves.toMatchObject({ next_before: 'b1' });
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
    });
    await calls.page(CID, 'b1');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: { ...at(CID), query: { before: 'b1' } },
    });
  });

  it('sends text with its client id, and the reply only when there is one', async () => {
    client.POST.mockResolvedValue({ data: { message: msg(2, ME), replayed: false } });
    await calls.send(CID, { clientMsgId: 'k1', body: 'Hi', replyTo: null });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
      body: { client_msg_id: 'k1', kind: 'text', body: 'Hi' },
    });
    await calls.send(CID, { clientMsgId: 'k2', body: 'Yes', replyTo: msg(1, OTHER).id });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
      body: { client_msg_id: 'k2', kind: 'text', body: 'Yes', reply_to: msg(1, OTHER).id },
    });
  });

  it('sends photos as an image message, in order, with the caption only when there is one', async () => {
    client.POST.mockResolvedValue({ data: { message: msg(2, ME), replayed: false } });
    await calls.send(CID, { clientMsgId: 'k3', body: '', replyTo: null, images: ['m1', 'm2'] });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
      body: {
        client_msg_id: 'k3',
        kind: 'image',
        attachments: [
          { media_id: 'm1', position: 0 },
          { media_id: 'm2', position: 1 },
        ],
      },
    });
    await calls.send(CID, { clientMsgId: 'k4', body: 'Us', replyTo: null, images: ['m1'] });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
      body: {
        client_msg_id: 'k4',
        kind: 'image',
        body: 'Us',
        attachments: [{ media_id: 'm1', position: 0 }],
      },
    });
  });

  it('sends a voice note as a voice message with its one attachment (P-0863)', async () => {
    client.POST.mockResolvedValue({ data: { message: msg(2, ME), replayed: false } });
    await calls.send(CID, { clientMsgId: 'k5', body: '', replyTo: null, voice: 'v1' });
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/messages', {
      params: at(CID),
      body: { client_msg_id: 'k5', kind: 'voice', attachments: [{ media_id: 'v1', position: 0 }] },
    });
  });

  it('deletes, reacts, removes the reaction and marks read', async () => {
    const id = msg(1, OTHER).id;
    client.DELETE.mockResolvedValue({});
    await calls.remove(id);
    expect(client.DELETE).toHaveBeenLastCalledWith('/v1/messages/{id}', { params: at(id) });
    client.PUT.mockResolvedValue({
      data: { message_id: id, user_id: ME, emoji: '👍', created_at: msg(1, OTHER).created_at },
    });
    await expect(calls.react(id, '👍')).resolves.toMatchObject({ emoji: '👍' });
    expect(client.PUT).toHaveBeenLastCalledWith('/v1/messages/{id}/reaction', {
      params: at(id),
      body: { emoji: '👍' },
    });
    await calls.unreact(id);
    expect(client.DELETE).toHaveBeenLastCalledWith('/v1/messages/{id}/reaction', {
      params: at(id),
    });
    client.POST.mockResolvedValue({});
    await calls.read(CID, id);
    expect(client.POST).toHaveBeenLastCalledWith('/v1/conversations/{id}/read', {
      params: at(CID),
      body: { last_read_message_id: id },
    });
  });

  it('searches, with the cursor for the next page', async () => {
    client.GET.mockResolvedValue({ data: { items: [], next_cursor: null, has_more: false } });
    await calls.search('ama');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/search', {
      params: { query: { q: 'ama' } },
    });
    await calls.search('ama', 'c2');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/search', {
      params: { query: { q: 'ama', cursor: 'c2' } },
    });
  });

  it('reads match_id (GAP-MOD08-64, P-0837): the match, or null for a chat without one', async () => {
    const match = '0190f0f0-0000-7000-8000-0000000000a9';
    client.GET.mockResolvedValueOnce({ data: { ...pageOf([]), match_id: match } });
    await expect(calls.page(CID)).resolves.toMatchObject({ match_id: match });
    client.GET.mockResolvedValueOnce({ data: pageOf([]) });
    expect((await calls.page(CID)).match_id).toBeNull();
    client.GET.mockResolvedValueOnce({ data: { ...pageOf([]), match_id: 'nope' } });
    await expect(calls.page(CID)).rejects.toMatchObject({ reason: 'bad_response' });
  });

  it('D10: changes the conversation, reads its media, searches in it and unmatches', async () => {
    client.PATCH.mockResolvedValue({ data: { ...pageOf([]).participant, muted: true } });
    await expect(calls.change(CID, { muted: true })).resolves.toMatchObject({ muted: true });
    expect(client.PATCH).toHaveBeenLastCalledWith('/v1/conversations/{id}', {
      params: at(CID),
      body: { muted: true },
    });
    client.GET.mockResolvedValue({ data: { items: [], next_cursor: null, has_more: false } });
    await calls.media(CID);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/{id}/media', {
      params: at(CID),
    });
    await calls.media(CID, 'm2');
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/{id}/media', {
      params: { ...at(CID), query: { cursor: 'm2' } },
    });
    await calls.search('park', null, CID);
    expect(client.GET).toHaveBeenLastCalledWith('/v1/conversations/search', {
      params: { query: { q: 'park', conversation_id: CID } },
    });
    client.POST.mockResolvedValue({});
    await calls.unmatch('0190f0f0-0000-7000-8000-0000000000a9');
    expect(client.POST).toHaveBeenLastCalledWith('/v1/matches/{id}/unmatch', {
      params: at('0190f0f0-0000-7000-8000-0000000000a9'),
    });
  });

  it('refuses a page that is not the contract’s shape', async () => {
    client.GET.mockResolvedValue({
      data: { ...pageOf([]), items: [{ ...msg(1, OTHER), kind: 'gif' }] },
    });
    await expect(calls.page(CID)).rejects.toMatchObject({ reason: 'bad_response' });
  });
});

describe('the cache updates', () => {
  it('lists each message once across pages, newest first', () => {
    const data = dataOf(
      pageOf([msg(3, ME), msg(2, OTHER)]),
      pageOf([msg(2, OTHER), msg(1, OTHER)]),
    );
    expect(threadMessages(data).map((m) => m.body)).toEqual([
      'Message 3',
      'Message 2',
      'Message 1',
    ]);
    expect(threadMessages(undefined)).toEqual([]);
  });

  it('a new message goes on top once; a known one changes nothing', () => {
    const data = dataOf(pageOf([msg(2, OTHER)]), pageOf([msg(1, OTHER)]));
    const next = withMessage(data, msg(3, ME));
    expect(threadMessages(next).map((m) => m.id)).toEqual([
      msg(3, ME).id,
      msg(2, OTHER).id,
      msg(1, OTHER).id,
    ]);
    expect(withMessage(next, msg(3, ME))).toBe(next);
    expect(withMessage(next, msg(1, OTHER))).toBe(next);
    expect(withMessage(undefined, msg(3, ME))).toBeUndefined();
  });

  it('a delete keeps the place, with no body, attachments or reactions', () => {
    const reacted = msg(2, OTHER, {
      reactions: [
        {
          message_id: msg(2, OTHER).id,
          user_id: ME,
          emoji: '👍',
          created_at: msg(2, OTHER).created_at,
        },
      ],
    });
    const data = dataOf(pageOf([reacted, msg(1, OTHER)]));
    const [first, second] = threadMessages(
      withDeleted(data, reacted.id, '2026-12-22T12:01:00.000Z'),
    );
    expect(first).toMatchObject({
      body: null,
      reactions: [],
      attachments: [],
      deleted_at: '2026-12-22T12:01:00.000Z',
    });
    expect(second).toEqual(msg(1, OTHER));
  });

  it('one reaction per member: a new one replaces theirs, null removes it, others stay', () => {
    const id = msg(1, OTHER).id;
    let data = dataOf(pageOf([msg(1, OTHER)]));
    data = withReaction(data, { message_id: id, user_id: OTHER, emoji: '😂', at: 'a' })!;
    data = withReaction(data, { message_id: id, user_id: ME, emoji: '👍', at: 'b' })!;
    data = withReaction(data, { message_id: id, user_id: ME, emoji: '❤️', at: 'c' })!;
    expect(
      threadMessages(data)[0]!.reactions.map(
        (r) => `${r.user_id === ME ? 'me' : 'them'}:${r.emoji}`,
      ),
    ).toEqual(['them:😂', 'me:❤️']);
    data = withReaction(data, { message_id: id, user_id: ME, emoji: null, at: 'd' })!;
    expect(threadMessages(data)[0]!.reactions.map((r) => r.emoji)).toEqual(['😂']);
  });

  it('the watermark moves on the newest page only', () => {
    const data = dataOf(pageOf([msg(2, ME)]), pageOf([msg(1, OTHER)]));
    const mark = {
      user_id: OTHER,
      last_read_message_id: msg(2, ME).id,
      last_read_at: '2026-12-22T12:00:00.000Z',
    };
    const next = withWatermark(data, mark)!;
    expect(next.pages[0]!.read_watermark).toEqual(mark);
    expect(next.pages[1]!.read_watermark).toBeNull();
  });
});

describe('what the thread shows', () => {
  it('counts reactions by emoji and marks the viewer’s', () => {
    const r = (user: string, emoji: string) => ({
      message_id: 'm',
      user_id: user,
      emoji,
      created_at: 'x',
    });
    expect(reactionCounts([r(OTHER, '👍'), r(ME, '👍'), r(OTHER, '😂')], ME)).toEqual([
      { emoji: '👍', count: 2, mine: true },
      { emoji: '😂', count: 1, mine: false },
    ]);
  });

  it('"Seen" goes under my newest message once the other member has read up to it', () => {
    const messages = [msg(3, OTHER), msg(2, ME), msg(1, ME)];
    const mark = (at: number, id: string | null = null) => ({
      user_id: OTHER,
      last_read_message_id: id,
      last_read_at: new Date(at).toISOString(),
    });
    expect(seenMessageId(messages, null, ME)).toBeNull();
    expect(seenMessageId(messages, mark(NOW - 8 * 60_000 - 1), ME)).toBeNull();
    expect(seenMessageId(messages, mark(NOW - 8 * 60_000), ME)).toBe(msg(2, ME).id);
    expect(seenMessageId(messages, mark(0, msg(2, ME).id), ME)).toBe(msg(2, ME).id);
    expect(seenMessageId(messages, { ...mark(NOW), last_read_at: null }, ME)).toBeNull();
    expect(seenMessageId(messages, mark(NOW), null)).toBeNull();
    expect(seenMessageId([msg(3, OTHER)], mark(NOW), ME)).toBeNull();
  });

  it('the read mark moves to the newest message not mine, a server line included', () => {
    expect(newestFromOthers([msg(3, ME), msg(2, null), msg(1, OTHER)], ME)).toEqual(msg(2, null));
    expect(newestFromOthers([msg(3, ME)], ME)).toBeNull();
  });
});

describe('a photo that may still be processing (GAP-MOD08-67)', () => {
  const field = (path: string, code: string) => ({ path, code, message: '' });
  it('is a 422 on the attachments, either code; anything else is not', () => {
    expect(
      mayBeProcessing({ reason: 'validation', fields: [field('attachments.0', 'invalid_format')] }),
    ).toBe(true);
    expect(
      mayBeProcessing({ reason: 'validation', fields: [field('attachments', 'not_allowed')] }),
    ).toBe(true);
    expect(
      mayBeProcessing({ reason: 'validation', fields: [field('attachments', 'out_of_range')] }),
    ).toBe(false);
    expect(
      mayBeProcessing({ reason: 'validation', fields: [field('body', 'invalid_format')] }),
    ).toBe(false);
    // P-0862 (#838): the 409 that replaces the 422 while processing.
    expect(mayBeProcessing({ reason: 'media_not_ready', fields: [] })).toBe(true);
    // An intro voice note's refusal names `media_id` (P-0863).
    expect(
      mayBeProcessing({ reason: 'validation', fields: [field('media_id', 'invalid_format')] }),
    ).toBe(true);
    expect(mayBeProcessing({ reason: 'validation', fields: [field('media_id', 'too_long')] })).toBe(
      false,
    );
    expect(
      mayBeProcessing({
        reason: 'safety_filter',
        fields: [field('attachments', 'invalid_format')],
      }),
    ).toBe(false);
  });
});
