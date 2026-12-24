import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react-native';
import type { ReactNode } from 'react';
import type { PickedFile, UploadLimits, UploadState } from './media-upload';
import { useMediaUpload, type MediaUploadDeps } from './use-media-upload';
import { useConfigStore } from './config';
import { CONFIG } from './config.test-support';

jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('./media-upload-ports', () => ({ uploadPorts: {} }));
jest.mock('./media-picker', () => ({ pickMedia: jest.fn() }));

// PM1's add (P-0668): pick, then upload, one at a time; the member is read again when it is done.
const LIMITS: UploadLimits = {
  mimeTypes: { photo: ['image/jpeg'], clip: ['video/mp4'] },
  maxBytes: { photo: 10, clip: 10 },
};
const PICKED: PickedFile = { uri: 'file:///p.jpg', kind: 'photo', mimeType: 'image/jpeg' };
const DONE: UploadState = { phase: 'done', asset: {} as never };

const hook = async (deps: Partial<MediaUploadDeps>, onDone = jest.fn()) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { onDone, ...(await renderHook(() => useMediaUpload(onDone, deps), { wrapper })) };
};

describe('useMediaUpload (P-0668)', () => {
  test('picks, uploads with the limits, reports each state, and reads the member again', async () => {
    const upload = jest.fn(async (_p, _l, _ports, onState: (s: UploadState) => void) => {
      onState({ phase: 'uploading', progress: 0.5 });
      onState(DONE);
      return DONE;
    });
    const { result, onDone } = await hook({
      pick: jest.fn(async () => PICKED),
      limits: async () => LIMITS,
      upload: upload as never,
    });
    await act(() => result.current.start('photo'));
    expect(upload).toHaveBeenCalledWith(PICKED, LIMITS, {}, expect.any(Function), undefined);
    expect(result.current.state).toEqual(DONE);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  test('P4 and GD4 (P-0924): the plan being bought goes with the upload', async () => {
    const upload = jest.fn(async () => DONE);
    const { result } = await hook({
      pick: jest.fn(async () => PICKED),
      limits: async () => LIMITS,
      upload: upload as never,
    });
    await act(() => result.current.start('photo', 'gold'));
    expect(upload).toHaveBeenCalledWith(PICKED, LIMITS, {}, expect.any(Function), 'gold');
  });

  test('a cancelled picker changes nothing', async () => {
    const upload = jest.fn();
    const { result, onDone } = await hook({ pick: jest.fn(async () => null), upload });
    await act(() => result.current.start('clip'));
    expect(result.current.state).toBeNull();
    expect(upload).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  test('a picker that fails is a file it could not read', async () => {
    const { result } = await hook({
      pick: jest.fn(async () => Promise.reject(new Error('denied'))),
    });
    await act(() => result.current.start('photo'));
    expect(result.current.state).toEqual({ phase: 'refused', refusal: { reason: 'unreadable' } });
  });

  test('without the limits nothing is sent', async () => {
    const upload = jest.fn();
    const { result } = await hook({
      pick: jest.fn(async () => PICKED),
      limits: async () => null,
      upload,
    });
    await act(() => result.current.start('photo'));
    expect(result.current.state).toMatchObject({ phase: 'failed' });
    expect(upload).not.toHaveBeenCalled();
  });

  test('a second add while one runs is ignored; it can be dismissed after', async () => {
    let finish: (state: UploadState) => void = () => {};
    const upload = jest.fn(
      (_p, _l, _ports, onState: (s: UploadState) => void) =>
        new Promise<UploadState>((resolve) => {
          onState({ phase: 'uploading', progress: 0.1 });
          finish = resolve;
        }),
    );
    const pick = jest.fn(async () => PICKED);
    const { result } = await hook({ pick, limits: async () => LIMITS, upload: upload as never });
    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = result.current.start('photo');
    });
    expect(result.current.busy).toBe(true);
    await act(() => result.current.start('photo'));
    expect(pick).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ phase: 'refused', refusal: { reason: 'too_large', limit: 10 } });
      await first;
    });
    await act(async () => result.current.dismiss());
    expect(result.current.state).toBeNull();
  });
});

describe('the limits come from the config store (P-0783)', () => {
  const KEYS = {
    'media.upload.mime_types': { photo: ['image/jpeg'], clip: ['video/mp4'] },
    'media.upload.max_bytes': { photo: 10, clip: 20 },
  };
  afterEach(() => useConfigStore.setState({ config: null }));

  test('the store answers: its limits go to the upload, with no config read', async () => {
    useConfigStore.setState({ config: CONFIG({ config: KEYS }) });
    const upload = jest.fn(async () => DONE);
    const { result } = await hook({ pick: jest.fn(async () => PICKED), upload: upload as never });
    await act(() => result.current.start('photo'));
    expect(upload).toHaveBeenCalledWith(
      PICKED,
      {
        mimeTypes: { photo: ['image/jpeg'], clip: ['video/mp4'] },
        maxBytes: { photo: 10, clip: 20 },
      },
      {},
      expect.any(Function),
      undefined,
    );
    const { unsignedApi } = jest.requireMock<{ unsignedApi: { GET: jest.Mock } }>('./auth/session');
    expect(unsignedApi.GET).not.toHaveBeenCalled();
  });

  test('keys missing from the config: the add fails, nothing is sent', async () => {
    useConfigStore.setState({ config: CONFIG({ config: {} }) });
    const upload = jest.fn(async () => DONE);
    const { result } = await hook({ pick: jest.fn(async () => PICKED), upload: upload as never });
    await act(() => result.current.start('photo'));
    expect(upload).not.toHaveBeenCalled();
    expect(result.current.state).toMatchObject({ phase: 'failed' });
  });
});
