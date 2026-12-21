import { blockSurfaceOf, createBlockCalls } from './safety';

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
