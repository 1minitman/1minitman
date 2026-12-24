import {
  blockSurfaceOf,
  createBlockCalls,
  createListCalls,
  createReportCalls,
  reportContextOf,
  reportSubjectOf,
} from './safety';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// The block calls (P-0747) against a mocked HTTP layer. Synthetic ids.
const USER = '0190f0f0-0000-7000-8000-0000000000b1';
const BLOCK = {
  id: '0190f0f0-0000-7000-8000-0000000000b2',
  undo_until: '2026-12-21T09:00:06.000Z',
};

test('block posts the person and the surface; unblock deletes by id', async () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(async () => ({ data: BLOCK })),
    DELETE: jest.fn(async () => ({ data: undefined })),
  };
  const calls = createBlockCalls(client);
  await expect(calls.block(USER, 'spec_profile')).resolves.toEqual(BLOCK);
  expect(client.POST).toHaveBeenCalledWith('/v1/blocks', {
    body: { blocked_user_id: USER, surface: 'spec_profile' },
  });
  await calls.unblock(BLOCK.id);
  expect(client.DELETE).toHaveBeenCalledWith('/v1/blocks/{id}', {
    params: { path: { id: BLOCK.id } },
  });
});

test('only surfaces the API knows', () => {
  expect(blockSurfaceOf('spec_profile')).toBe('spec_profile');
  expect(blockSurfaceOf('dm_thread')).toBe('dm_thread');
  expect(blockSurfaceOf('nowhere')).toBeNull();
  expect(blockSurfaceOf(undefined)).toBeNull();
  expect(blockSurfaceOf(['spec_profile'])).toBeNull();
});

test('report reasons: the page items, in catalogue order (P-0748)', async () => {
  const client = {
    GET: jest.fn(async () => ({
      data: {
        type: 'report-reasons',
        items: [
          { key: 'fake', label_key: 'report.fake', sort: 2, human_within_1h: false },
          { key: 'harass', label_key: 'report.harass', sort: 1, human_within_1h: true },
        ],
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      },
    })),
    POST: jest.fn(),
    DELETE: jest.fn(),
  };
  const reasons = await createReportCalls(client).reasons();
  expect(client.GET).toHaveBeenCalledWith('/v1/options/{type}', {
    params: { path: { type: 'report-reasons' } },
  });
  expect(reasons.map((reason) => reason.key)).toEqual(['harass', 'fake']);
});

test('a person report: the body as the API takes it, with the key and the screenshots', async () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(async () => ({ data: { public_ref: 'R-12', status: 'open' } })),
    DELETE: jest.fn(),
  };
  const KEY = '0190f0f0-0000-7000-8000-0000000000k1';
  const SHOT = '0190f0f0-0000-7000-8000-0000000000e1';
  await expect(
    createReportCalls(client).report(
      {
        userId: USER,
        context: 'spec_profile',
        reasonKey: 'fake',
        details: null,
        includeMessages: false,
        alsoBlock: true,
        screenshotIds: [SHOT],
      },
      KEY,
    ),
  ).resolves.toEqual({ public_ref: 'R-12', status: 'open' });
  expect(client.POST).toHaveBeenCalledWith('/v1/reports', {
    params: { header: { 'idempotency-key': KEY } },
    body: {
      subject_type: 'user',
      reported_user_id: USER,
      context: 'spec_profile',
      reason_key: 'fake',
      include_messages: false,
      also_block: true,
      screenshot_media_ids: [SHOT],
    },
  });
  expect(reportContextOf('block_sheet')).toBe('block_sheet');
  expect(reportContextOf('nowhere')).toBeNull();
});

test('a group message report names its subject and its sender (P-0868)', async () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(async () => ({ data: { public_ref: 'R-13', status: 'open' } })),
    DELETE: jest.fn(),
  };
  const MESSAGE = '0190f0f0-0000-7000-8000-00000000c003';
  await createReportCalls(client).report(
    {
      userId: USER,
      context: 'chat_actions',
      reasonKey: 'harass',
      details: null,
      includeMessages: true,
      alsoBlock: false,
      screenshotIds: [],
      subject: { type: 'group_message', id: MESSAGE },
    },
    'k',
  );
  expect(client.POST).toHaveBeenCalledWith(
    '/v1/reports',
    expect.objectContaining({
      body: expect.objectContaining({
        subject_type: 'group_message',
        subject_id: MESSAGE,
        reported_user_id: USER,
        context: 'chat_actions',
      }),
    }),
  );
  expect(reportSubjectOf('group_message', MESSAGE)).toEqual({ type: 'group_message', id: MESSAGE });
  expect(reportSubjectOf('group_message', '')).toBeNull();
  expect(reportSubjectOf('group_message', undefined)).toBeNull();
  expect(reportSubjectOf('message', MESSAGE)).toBeNull();
});

test('a group report names the group and no member (P-0869)', async () => {
  const client = {
    GET: jest.fn(),
    POST: jest.fn(async () => ({ data: { public_ref: 'R-14', status: 'open' } })),
    DELETE: jest.fn(),
  };
  const GROUP = '0190f0f0-0000-7000-8000-00000000a001';
  await createReportCalls(client).report(
    {
      userId: null,
      context: 'group_info',
      reasonKey: 'harass',
      details: null,
      includeMessages: false,
      alsoBlock: false,
      screenshotIds: [],
      subject: { type: 'group', id: GROUP },
    },
    'k',
  );
  expect(client.POST).toHaveBeenCalledWith(
    '/v1/reports',
    expect.objectContaining({
      body: {
        subject_type: 'group',
        subject_id: GROUP,
        context: 'group_info',
        reason_key: 'harass',
        include_messages: false,
        also_block: false,
        screenshot_media_ids: [],
      },
    }),
  );
  expect(reportSubjectOf('group', GROUP)).toEqual({ type: 'group', id: GROUP });
});

describe('H5 lists (P-0751)', () => {
  const page = (items: unknown[], cursor: string | null = null) => ({
    items,
    next_cursor: cursor,
    prev_cursor: null,
    has_more: cursor !== null,
  });
  const PERSON = {
    user_id: USER,
    nickname: 'Tunde',
    photo_url: null,
    photo_url_expires_at: null,
  };

  test('blocked and hidden pages, with the cursor when there is one; unhide by person', async () => {
    const client = {
      GET: jest.fn(async (path: string) => ({
        data:
          path === '/v1/me/blocked'
            ? page(
                [
                  {
                    ...PERSON,
                    block_id: BLOCK.id,
                    blocked_at: BLOCK.undo_until,
                    undo_until: BLOCK.undo_until,
                  },
                ],
                'c2',
              )
            : page([{ ...PERSON, hidden_at: BLOCK.undo_until }]),
      })),
      POST: jest.fn(),
      DELETE: jest.fn(async () => ({ data: undefined })),
    };
    const calls = createListCalls(client);
    await expect(calls.blocked(null)).resolves.toMatchObject({ has_more: true, next_cursor: 'c2' });
    await calls.blocked('c2');
    await expect(calls.hidden(null)).resolves.toMatchObject({ items: [{ user_id: USER }] });
    expect(client.GET.mock.calls).toEqual([
      ['/v1/me/blocked', { params: {} }],
      ['/v1/me/blocked', { params: { query: { cursor: 'c2' } } }],
      ['/v1/me/hidden', { params: {} }],
    ]);
    await calls.unhide(USER);
    expect(client.DELETE).toHaveBeenCalledWith('/v1/me/hidden/{userId}', {
      params: { path: { userId: USER } },
    });
  });
});
