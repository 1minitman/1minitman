import { blockSurfaceOf, createBlockCalls, createReportCalls, reportContextOf } from './safety';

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
