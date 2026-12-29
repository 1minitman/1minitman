import { describe, expect, test } from 'bun:test';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { createMiddleware } from 'hono/factory';
import type { MemberGuards } from '../../platform/auth/member';
import type { ProblemError } from '../../platform/errors';
import type { AppEnv } from '../../platform/http/context';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler } from '../../platform/http/problem';
import { createRouter } from '../../platform/http/router';
import type { Logger } from '../../platform/logger';
import {
  CHAT_PAGE_SIZE,
  ChatStoreError,
  chatCodecs,
  driverCode,
  scrubbed,
  containsPattern,
  createChatReads,
  mountChatListRoutes,
  mountChatThreadRoutes,
  nullChatSigner,
  previewOf,
  THREAD_PAGE_SIZE,
  watermarkAsked,
  type ChatReader,
  type ChatReads,
  type ChatSigner,
} from './index';

// The chat reads (MOD-08-API-05, P-0449; rules 12 and 24; TRX-255): the rules, the service against
// fakes, and the routes, with every log line watched for a body or a search text.

const ME = '0190a8a4-0000-7000-8000-000000000449';
const MATCH = '0190a8a4-0000-7000-8000-00000000099a';
const ADA = '0190a8a4-0000-7000-8000-000000000450';
const CONV = '0190a8a4-0000-7000-8000-000000000451';
const T = '2026-12-12T09:00:00.000000Z';
/** T as a cursor key: microseconds since the epoch. */
const K = String(Date.parse(T) * 1000);

const resolver = (receipts: boolean): EntitlementResolver => ({
  resolve: () => Promise.resolve({ entitlements: { 'chat.read_receipts': receipts } } as never),
});

const signer: ChatSigner = {
  photo: ({ mediaId, variant }) =>
    Promise.resolve(`https://media.test/${mediaId}${variant ? `/${variant}` : ''}`),
  attachments: (_viewer, ids) =>
    Promise.resolve(
      new Map(
        ids.map((id) => [
          id,
          { url: `https://media.test/${id}`, expiresAt: '2030-01-01T00:00:00.000Z' },
        ]),
      ),
    ),
};

/** P-1106: a media id is a UUID in the contract. */
const M_ADA = '0190a8a4-0000-7000-9000-0000000000ad';

const chatRow = (i: number) => ({
  conversationId: `0190a8a4-0000-7000-8000-${String(1000 + i).padStart(12, '0')}`,
  kind: 'direct_spec',
  matchId: null,
  state: 'open',
  otherUserId: ADA,
  otherNickname: i === 0 ? null : 'Ada',
  otherPhotoMediaId: i === 0 ? null : M_ADA,
  lastMessageAt: T,
  lastMessagePreview: 'hello',
  unreadCount: 1,
  holdsSlot: true,
  muted: false,
  readOnlyReason: null,
  sortKey: K,
});

const fakeReader = (over: Partial<ChatReader> = {}): { reader: ChatReader; calls: unknown[] } => {
  const calls: unknown[] = [];
  const reader: ChatReader = {
    list: (id, after, limit) => {
      calls.push(['list', id, after, limit]);
      return Promise.resolve(Array.from({ length: limit }, (_, i) => chatRow(i)));
    },
    search: (id, input) => {
      calls.push(['search', id, input]);
      return Promise.resolve([
        {
          conversationId: CONV,
          otherUserId: ADA,
          otherNickname: 'Ada',
          otherPhotoMediaId: null,
          matched: 'message' as const,
          messageId: '0190a8a4-0000-7000-8000-000000000452',
          messageBody: 'x'.repeat(200),
          messageCreatedAt: T,
          sortKey: K,
          sortId: '0190a8a4-0000-7000-8000-000000000452',
        },
      ]);
    },
    other: () =>
      Promise.resolve({
        matchId: MATCH,
        userId: ADA,
        nickname: 'Ada',
        mainPhotoMediaId: M_ADA,
        isVerified: true,
      }),
    participant: () =>
      Promise.resolve({
        conversationId: CONV,
        state: 'open',
        muted: false,
        archived: false,
        sendReadReceipts: null,
        readOnlyReason: null,
        unreadCount: 0,
        lastReadMessageId: null,
      }),
    thread: (id, conv, before, limit) => {
      calls.push(['thread', id, conv, before, limit]);
      return Promise.resolve([
        {
          id: '0190a8a4-0000-7000-8000-000000000453',
          conversationId: CONV,
          senderId: ADA,
          kind: 'text',
          body: 'secret',
          replyToId: null,
          effectKey: null,
          meetupId: null,
          safetyVerdict: 'clean',
          createdAt: T,
          cursorKey: K,
          deletedAt: T,
          attachments: [
            {
              id: '0190a8a4-0000-7000-8000-000000000455',
              mediaId: '0190a8a4-0000-7000-8000-000000000456',
              ownerId: ADA,
              position: 0,
            },
          ],
          reactions: [
            {
              messageId: '0190a8a4-0000-7000-8000-000000000453',
              userId: ME,
              emoji: '👍',
              createdAt: T,
            },
          ],
        },
      ]);
    },
    media: () =>
      Promise.resolve([
        {
          id: '0190a8a4-0000-7000-8000-000000000454',
          mediaId: '0190a8a4-0000-7000-8000-000000000457',
          ownerId: ADA,
          position: 0,
          messageId: '0190a8a4-0000-7000-8000-000000000453',
          kind: 'image',
          createdAt: T,
          cursorKey: K,
        },
      ]),
    watermark: (id, conv) => {
      calls.push(['watermark', id, conv]);
      return Promise.resolve({ userId: ADA, lastReadMessageId: null, lastReadAt: T });
    },
    message: () => Promise.resolve(null),
    ...over,
  };
  return { reader, calls };
};

const service = (reader: ChatReader, receipts = false, sign: ChatSigner = signer) =>
  createChatReads({ reader, signer: sign, entitlements: resolver(receipts), codecs: chatCodecs() });

const problemOf = async (run: () => Promise<unknown>) => {
  try {
    await run();
    return null;
  } catch (error) {
    return error as ProblemError;
  }
};

describe('the chat rules', () => {
  test('a search text matches literally: wildcards and the escape are escaped', () => {
    expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%');
  });

  test('a preview is the first 120 characters, by code point', () => {
    expect(previewOf('😀'.repeat(130))).toBe('😀'.repeat(120));
    expect(previewOf(null)).toBeNull();
  });

  test('the watermark is asked only for a Gold viewer outside a request or a closed chat', () => {
    expect(watermarkAsked(true, 'open')).toBe(true);
    expect(watermarkAsked(true, 'read_only')).toBe(true);
    expect(watermarkAsked(true, 'request')).toBe(false);
    expect(watermarkAsked(true, 'closed')).toBe(false);
    expect(watermarkAsked(false, 'open')).toBe(false);
  });
});

describe('the chat service', () => {
  test('the list: a page, a placeholder for a hidden or blocked member, a next cursor that continues', async () => {
    const { reader, calls } = fakeReader();
    const reads = service(reader);
    const page = await reads.list(ME, undefined);
    expect(page.items).toHaveLength(CHAT_PAGE_SIZE);
    expect(page.items[0]).toMatchObject({
      other_nickname: null,
      other_photo_url: null,
      other_photo_media_id: null,
      other_photo_variants: null,
    });
    expect(page.items[1]).toMatchObject({
      other_nickname: 'Ada',
      other_photo_url: `https://media.test/${M_ADA}`,
      other_photo_media_id: M_ADA,
      other_photo_variants: {
        avatar: `https://media.test/${M_ADA}/avatar`,
        card: `https://media.test/${M_ADA}/card`,
        full: `https://media.test/${M_ADA}/full`,
      },
    });
    expect(page.has_more).toBe(true);
    await reads.list(ME, page.next_cursor!);
    expect((calls[1] as unknown[])[2]).toEqual({
      key: K,
      id: chatRow(CHAT_PAGE_SIZE - 1).conversationId,
    });
    expect((await problemOf(() => reads.list(ME, 'not-a-cursor')))?.code).toBe('validation');
  });

  test('without the signer wired, no photo URL is ever made up', async () => {
    const page = await service(fakeReader().reader, false, nullChatSigner).list(ME, undefined);
    expect(page.items.every((item) => item.other_photo_url === null)).toBe(true);
  });

  test('the search: the pattern escaped, the preview cut, a conversation the caller is not in is 404', async () => {
    const { reader, calls } = fakeReader();
    const hits = await service(reader).search(ME, { q: 'a_b', conversation_id: CONV });
    expect(hits.items[0]!.message_preview).toHaveLength(120);
    expect(hits).toMatchObject({ has_more: false, next_cursor: null });
    expect((calls[0] as unknown[])[2]).toMatchObject({
      pattern: '%a\\_b%',
      conversationId: CONV,
      limit: CHAT_PAGE_SIZE + 1,
    });
    const outside = service(fakeReader({ search: () => Promise.resolve(null) }).reader);
    expect((await problemOf(() => outside.search(ME, { q: 'ab' })))?.code).toBe('not_found');
  });

  test('the thread: a deleted message shows no body; attachments signed; the watermark only for a Gold viewer', async () => {
    const { reader, calls } = fakeReader();
    const plain = await service(reader, false).thread(ME, CONV, undefined);
    expect(plain.items[0]).toMatchObject({ body: null, deleted_at: T });
    expect(plain.items[0]!.attachments).toEqual([
      {
        id: '0190a8a4-0000-7000-8000-000000000455',
        media_id: '0190a8a4-0000-7000-8000-000000000456',
        position: 0,
        url: 'https://media.test/0190a8a4-0000-7000-8000-000000000456',
        url_expires_at: '2030-01-01T00:00:00.000Z',
        duration_ms: null,
      },
    ]);
    expect(plain.read_watermark).toBeNull();
    expect(calls.some((c) => (c as unknown[])[0] === 'watermark')).toBe(false);
    const gold = await service(reader, true).thread(ME, CONV, undefined);
    expect(gold.read_watermark).toEqual({
      user_id: ADA,
      last_read_message_id: null,
      last_read_at: T,
    });
    expect((calls.find((c) => (c as unknown[])[0] === 'thread') as unknown[])[4]).toBe(
      THREAD_PAGE_SIZE + 1,
    );
  });

  test('P-0837 (GAP-MOD08-63): the thread names the other member for D9’s header, the photo signed; a hidden or blocked profile is the placeholder', async () => {
    const shown = await service(fakeReader().reader).thread(ME, CONV, undefined);
    // GAP-MOD08-64: the match id for D10's Unmatch; null for a Direct Spec chat.
    expect(shown.match_id).toBe(MATCH);
    expect(shown.other).toEqual({
      user_id: ADA,
      nickname: 'Ada',
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: {
        avatar: `https://media.test/${M_ADA}/avatar`,
        card: `https://media.test/${M_ADA}/card`,
        full: `https://media.test/${M_ADA}/full`,
      },
      is_verified: true,
    });
    const veiled = fakeReader({
      other: () =>
        Promise.resolve({
          matchId: null,
          userId: ADA,
          nickname: null,
          mainPhotoMediaId: null,
          isVerified: false,
        }),
    });
    const direct = await service(veiled.reader).thread(ME, CONV, undefined);
    expect(direct.match_id).toBeNull();
    expect(direct.other).toEqual({
      user_id: ADA,
      nickname: null,
      photo_url: null,
      photo_media_id: null,
      photo_variants: null,
      is_verified: false,
    });
  });

  test('rule 12: a request hides the watermark even from Gold; no participant row is 404 for thread and media', async () => {
    const request = fakeReader({
      participant: () =>
        Promise.resolve({
          conversationId: CONV,
          state: 'request',
          muted: false,
          archived: false,
          sendReadReceipts: null,
          readOnlyReason: null,
          unreadCount: 0,
          lastReadMessageId: null,
        }),
    });
    expect(
      (await service(request.reader, true).thread(ME, CONV, undefined)).read_watermark,
    ).toBeNull();
    expect(request.calls.some((c) => (c as unknown[])[0] === 'watermark')).toBe(false);
    const outside = service(fakeReader({ participant: () => Promise.resolve(null) }).reader);
    expect((await problemOf(() => outside.thread(ME, CONV, undefined)))?.code).toBe('not_found');
    expect((await problemOf(() => outside.media(ME, CONV, undefined)))?.code).toBe('not_found');
  });

  test('the page sizes are chat.page_size and chat.thread_page_size, read on each call (P-1007)', async () => {
    const asked: [string, number][] = [];
    const { reader } = fakeReader();
    const recording: ChatReader = {
      ...reader,
      list: (id, after, limit) => {
        asked.push(['list', limit]);
        return reader.list(id, after, limit);
      },
      search: (id, query) => {
        asked.push(['search', query.limit]);
        return reader.search(id, query);
      },
      thread: (id, conv, at, limit) => {
        asked.push(['thread', limit]);
        return reader.thread(id, conv, at, limit);
      },
      media: (id, conv, after, limit) => {
        asked.push(['media', limit]);
        return reader.media(id, conv, after, limit);
      },
    };
    let chat = 7;
    let thread = 12;
    const reads = createChatReads({
      reader: recording,
      signer,
      entitlements: resolver(false),
      codecs: chatCodecs(),
      pageSizes: { chat: () => chat, thread: () => thread },
    });
    const page = await reads.list(ME, undefined);
    // One more than the page is asked, to know whether there is a next page.
    expect(page.items).toHaveLength(7);
    expect(page.has_more).toBe(true);
    await reads.search(ME, { q: 'ab' });
    await reads.thread(ME, CONV, undefined);
    await reads.media(ME, CONV, undefined);
    chat = 3;
    thread = 4;
    await reads.list(ME, undefined);
    await reads.thread(ME, CONV, undefined);
    expect(asked).toEqual([
      ['list', 8],
      ['search', 8],
      ['thread', 13],
      ['media', 8],
      ['list', 4],
      ['thread', 5],
    ]);
  });

  test('the media: signed, one page', async () => {
    const page = await service(fakeReader().reader).media(ME, CONV, undefined);
    expect(page).toMatchObject({ has_more: false, next_cursor: null });
    expect(page.items[0]).toMatchObject({
      url: 'https://media.test/0190a8a4-0000-7000-8000-000000000457',
      kind: 'image',
    });
  });

  test('P-0809: a page’s attachments are signed in one call for the viewer, never one per message; an id the signer leaves out is null', async () => {
    const asked: [string, readonly string[]][] = [];
    const recording: ChatSigner = {
      photo: () => Promise.resolve(null),
      attachments: (viewer, ids) => {
        asked.push([viewer, ids]);
        return Promise.resolve(
          new Map(
            ids
              .filter((id) => !id.endsWith('a'))
              .map((id) => [id, { url: `https://media.test/${id}`, expiresAt: T }]),
          ),
        );
      },
    };
    const base = fakeReader().reader;
    const [first] = await base.thread(ME, CONV, undefined, 2);
    const [row] = await base.media(ME, CONV, undefined, 2);
    // Two messages on a page, each with its own attachment, and two media rows.
    const reader = fakeReader({
      thread: () =>
        Promise.resolve([
          first!,
          {
            ...first!,
            id: '0190a8a4-0000-7000-8000-00000000045b',
            attachments: [
              {
                ...first!.attachments[0]!,
                id: '0190a8a4-0000-7000-8000-00000000045c',
                mediaId: '0190a8a4-0000-7000-8000-00000000045a',
              },
            ],
          },
        ]),
      media: () =>
        Promise.resolve([
          row!,
          {
            ...row!,
            id: '0190a8a4-0000-7000-8000-00000000045d',
            mediaId: '0190a8a4-0000-7000-8000-00000000045a',
          },
        ]),
    }).reader;
    const thread = await service(reader, false, recording).thread(ME, CONV, undefined);
    expect(thread.items.map((m) => m.attachments[0]!.url)).toEqual([
      'https://media.test/0190a8a4-0000-7000-8000-000000000456',
      null,
    ]);
    const media = await service(reader, false, recording).media(ME, CONV, undefined);
    expect(media.items.map((m) => m.url)).toEqual([
      'https://media.test/0190a8a4-0000-7000-8000-000000000457',
      null,
    ]);
    expect(asked).toEqual([
      [ME, ['0190a8a4-0000-7000-8000-000000000456', '0190a8a4-0000-7000-8000-00000000045a']],
      [ME, ['0190a8a4-0000-7000-8000-000000000457', '0190a8a4-0000-7000-8000-00000000045a']],
    ]);
  });

  test('P-1106: with a one-check signer, each photo is signed once with its sizes, never by photo()', async () => {
    const asked: string[] = [];
    const oneCheck: ChatSigner = {
      ...signer,
      photo: () => Promise.reject(new Error('photo() is not used when photoWithVariants exists')),
      photoWithVariants: ({ mediaId }) => {
        asked.push(mediaId);
        return Promise.resolve({
          url: `https://media.test/${mediaId}`,
          variants: { avatar: 'https://media.test/a', card: 'https://media.test/c', full: null },
        });
      },
    };
    const other = (await service(fakeReader().reader, false, oneCheck).thread(ME, CONV, undefined))
      .other;
    expect(asked).toEqual([M_ADA]);
    expect(other).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: { avatar: 'https://media.test/a', card: 'https://media.test/c', full: null },
    });
  });

  test('P-1106: the list, search and thread show a photo processed before the named sizes with its photo_url, its media id and null sizes', async () => {
    const legacy: ChatSigner = {
      ...signer,
      photo: ({ mediaId, variant }) =>
        Promise.resolve(variant ? null : `https://media.test/${mediaId}`),
    };
    const reads = service(fakeReader().reader, false, legacy);
    const sizes = { avatar: null, card: null, full: null };
    expect((await reads.list(ME, undefined)).items[1]).toMatchObject({
      other_photo_url: `https://media.test/${M_ADA}`,
      other_photo_media_id: M_ADA,
      other_photo_variants: sizes,
    });
    const base = fakeReader().reader;
    const withPhoto = fakeReader({
      search: async (id, input) =>
        ((await base.search(id, input)) ?? []).map((row) => ({
          ...row,
          otherPhotoMediaId: M_ADA,
        })),
    }).reader;
    expect(
      (await service(withPhoto, false, legacy).search(ME, { q: 'ab' })).items[0],
    ).toMatchObject({
      other_photo_url: `https://media.test/${M_ADA}`,
      other_photo_media_id: M_ADA,
      other_photo_variants: sizes,
    });
    // With the sizes stored, each is signed.
    expect((await service(withPhoto).search(ME, { q: 'ab' })).items[0]).toMatchObject({
      other_photo_media_id: M_ADA,
      other_photo_variants: { avatar: `https://media.test/${M_ADA}/avatar` },
    });
    expect((await reads.thread(ME, CONV, undefined)).other).toMatchObject({
      photo_url: `https://media.test/${M_ADA}`,
      photo_media_id: M_ADA,
      photo_variants: sizes,
    });
  });
});

describe('rule 24: store failures', () => {
  test('a failure is rethrown naming the driver code only, never the query parameters', async () => {
    const leak = new Error('Failed query: select … params: %topsecretword%');
    const coded = await scrubbed('chat search', () =>
      Promise.reject(Object.assign(leak, { cause: { code: '57014' } })),
    ).catch((error: unknown) => error as Error);
    expect(coded).toBeInstanceOf(ChatStoreError);
    expect(coded.message).toBe('chat search failed (57014)');
    expect(driverCode(new TypeError('topsecretword'))).toBe('TypeError');
    expect(driverCode('not an error')).toBe('unknown');
    expect(await scrubbed('x', () => Promise.resolve(7))).toBe(7);
  });
});

describe('the chat routes', () => {
  const guards: MemberGuards = {
    requireMember: () =>
      createMiddleware<AppEnv>(async (c, next) => {
        c.set('member', { memberId: ME, sessionId: 's', clientKind: 'app' });
        await next();
      }),
    requireRecentAuth: () => createMiddleware<AppEnv>(async (_c, next) => next()),
  };
  /** A logger that keeps every line it is given, children included. */
  const watching = () => {
    const lines: string[] = [];
    const record = (...args: unknown[]) => lines.push(JSON.stringify(args));
    const logger = {
      debug: record,
      info: record,
      warn: record,
      error: record,
      child: () => logger,
    } as unknown as Logger;
    return { logger, lines };
  };
  const appWith = (chat: ChatReads | undefined, logger: Logger) => {
    const app = createRouter().basePath('/v1');
    app.use('*', requestContext(logger));
    app.onError(errorHandler);
    mountChatListRoutes(app, { guards, ...(chat ? { chat } : {}) });
    mountChatThreadRoutes(app, { guards, ...(chat ? { chat } : {}) });
    return app;
  };

  test('rule 24: no body, preview or search text reaches a log, on success or failure', async () => {
    const { logger, lines } = watching();
    const app = appWith(service(fakeReader().reader), logger);
    expect((await app.request('/v1/conversations')).status).toBe(200);
    expect((await app.request('/v1/conversations/search?q=topsecretword')).status).toBe(200);
    expect((await app.request(`/v1/conversations/${CONV}/messages`)).status).toBe(200);
    expect((await app.request(`/v1/conversations/${CONV}/media`)).status).toBe(200);
    // A failing search still logs nothing of its text.
    const broken = appWith(
      service(
        fakeReader({
          search: () =>
            Promise.reject(
              Object.assign(new Error('Failed query: select … params: %topsecretword%'), {
                cause: { code: '57014' },
              }),
            ),
        }).reader,
      ),
      logger,
    );
    expect((await broken.request('/v1/conversations/search?q=topsecretword')).status).toBe(500);
    const all = lines.join('\n');
    expect(all).not.toContain('topsecretword');
    expect(all).not.toContain('secret');
    expect(all).not.toContain('hello');
  });

  test('a search shorter than 2 characters is 422; without a service the routes answer 503', async () => {
    const { logger } = watching();
    expect(
      (await appWith(service(fakeReader().reader), logger).request('/v1/conversations/search?q=a'))
        .status,
    ).toBe(422);
    const bare = appWith(undefined, logger);
    for (const path of [
      '/v1/conversations',
      '/v1/conversations/search?q=ab',
      `/v1/conversations/${CONV}/messages`,
      `/v1/conversations/${CONV}/media`,
    ]) {
      expect((await bare.request(path)).status).toBe(503);
    }
  });
});
