import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import { DATA_SAVER_KEY, useDataSaver } from './data-saver';
import { settingsCalls } from './settings';
import { kv } from './storage/kv';

jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./settings', () => ({
  ...jest.requireActual('./settings'),
  settingsCalls: { settings: jest.fn() },
}));

// P-1186 (TRX-960): the member's data saver, from the server, with the device's copy for first paint.
const settings = jest.mocked(settingsCalls.settings);
const render = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useDataSaver(), { wrapper });
};

beforeEach(() => {
  jest.clearAllMocks();
  kv.remove(DATA_SAVER_KEY);
});

describe('useDataSaver', () => {
  it('off by default, before any answer and with no copy on the device', async () => {
    settings.mockReturnValue(new Promise(() => undefined));
    const { result } = await render();
    expect(result.current).toBe(false);
  });

  it("the server's answer wins, and is kept on the device for the next start", async () => {
    settings.mockResolvedValue({ data_saver: true } as never);
    const { result } = await render();
    await waitFor(() => expect(result.current).toBe(true));
    expect(kv.get(DATA_SAVER_KEY)).toBe(true);
  });

  it("before the answer comes, the device's copy is used (a cold start prefetches nothing)", async () => {
    kv.set(DATA_SAVER_KEY, true);
    let answer!: (value: unknown) => void;
    settings.mockReturnValue(new Promise((resolve) => (answer = resolve)) as never);
    const { result } = await render();
    expect(result.current).toBe(true);
    answer({ data_saver: false });
    await waitFor(() => expect(result.current).toBe(false));
    expect(kv.get(DATA_SAVER_KEY)).toBe(false);
  });

  it('a failed read keeps the copy on the device', async () => {
    kv.set(DATA_SAVER_KEY, true);
    settings.mockRejectedValue(new Error('down'));
    const { result } = await render();
    await waitFor(() => expect(settings).toHaveBeenCalled());
    expect(result.current).toBe(true);
  });

  it('is removed on sign-out with the other member keys', () => {
    expect(DATA_SAVER_KEY.keepOnSignOut).toBe(false);
  });
});
