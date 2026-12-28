import { createMMKV } from 'react-native-mmkv';
import { useNetworkStore } from './network';
import { createOutbox } from './outbox';
import {
  createStatusCalls,
  noteLength,
  noteOf,
  registerStatusSender,
  saveStatus,
  STATUS_KIND,
  type StatusCalls,
} from './status';
import { createKv } from './storage/kv';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));

// D2's status calls (P-0716), with a mocked HTTP layer.
const SAVED = { presence: 'away' as const, note: 'Free tonight' };
const calls = (): jest.Mocked<StatusCalls> => ({
  save: jest.fn<ReturnType<StatusCalls['save']>, Parameters<StatusCalls['save']>>(
    async () => SAVED,
  ),
});
const box = () => {
  const made = createOutbox({ storage: createKv(createMMKV({ id: `status-${Math.random()}` })) });
  made.setMember('0190f0f0-0000-7000-8000-0000000000m2');
  return made;
};

beforeEach(() => useNetworkStore.setState({ online: true }));

test('the note: trimmed, empty is null, counted in code points', () => {
  expect(noteOf('  Free tonight  ')).toBe('Free tonight');
  expect(noteOf('   ')).toBeNull();
  expect(noteLength('🙂🙂')).toBe(2);
});

test('PUT /v1/me/status with the presence and note', async () => {
  const client = { PUT: jest.fn(async () => ({ data: SAVED })) };
  await expect(createStatusCalls(client as never).save('away', 'Free tonight')).resolves.toEqual(
    SAVED,
  );
  expect(client.PUT).toHaveBeenCalledWith('/v1/me/status', {
    body: { presence: 'away', note: 'Free tonight' },
  });
});

test('online: sent at once, and a refusal reaches the caller', async () => {
  const api = calls();
  const outbox = box();
  await expect(saveStatus('dnd', null, api, outbox)).resolves.toEqual({ sent: SAVED });
  expect(api.save).toHaveBeenCalledWith('dnd', null);
  expect(outbox.pending()).toEqual([]);
  api.save.mockRejectedValueOnce(new Error('refused'));
  await expect(saveStatus('invisible', null, api, outbox)).rejects.toThrow('refused');
});

test('offline: queued, then sent in order on reconnect so the last choice wins', async () => {
  useNetworkStore.setState({ online: false });
  const api = calls();
  const outbox = box();
  registerStatusSender(outbox, api);
  await expect(saveStatus('away', 'Back at 6', api, outbox)).resolves.toEqual({ queued: true });
  await saveStatus('dnd', null, api, outbox);
  expect(api.save).not.toHaveBeenCalled();
  expect(outbox.pending().map((item) => [item.kind, item.payload])).toEqual([
    [STATUS_KIND, { presence: 'away', note: 'Back at 6' }],
    [STATUS_KIND, { presence: 'dnd', note: null }],
  ]);
  useNetworkStore.setState({ online: true });
  await outbox.flush();
  expect(api.save.mock.calls).toEqual([
    ['away', 'Back at 6'],
    ['dnd', null],
  ]);
  expect(outbox.pending()).toEqual([]);
});

test('P-1184: offline, a save the outbox does not keep is not "queued": the caller is told', async () => {
  useNetworkStore.setState({ online: false });
  const api = calls();
  const outbox = box();
  outbox.setMember(null); // nobody known to be signed in: nothing can be kept
  outbox.clear();
  await expect(saveStatus('away', null, api, outbox)).rejects.toMatchObject({
    reason: 'no_connection',
  });
  expect(api.save).not.toHaveBeenCalled();
  expect(outbox.pending()).toEqual([]);
});
