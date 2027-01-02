import { act, renderHook } from '@testing-library/react-native';
import { submitWhenReady, useIdUpload, type IdUploadDeps } from './age-check';
import { AppError } from './errors';
import { pickerOptions } from './media-picker';
import type { UploadLimits, UploadPorts, UploadState } from './media-upload';

// The age check's ID handling (P-1438, coordinator's rules of 2 Jan 2027). Synthetic files only.
jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-file-system', () => ({ File: jest.fn() }));

const PICKED = 'file:///cache/ImagePicker/picked.jpg';
const ENCODED = 'file:///cache/ImageManipulator/encoded.jpg';
const MEDIA = '0190f0f0-0000-7000-8000-0000000000e1';
const LIMITS = {
  mimeTypes: { evidence: ['image/jpeg'] },
  maxBytes: { evidence: 1 },
} as never as UploadLimits;
const CHECK = { status: 'open', due_at: null, submitted_at: '2027-01-02T10:00:00.000Z' } as const;

const refusal = (reason: string) =>
  new AppError({
    reason,
    status: 409,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  } as never);

const setup = async (over: Partial<IdUploadDeps> = {}) => {
  const launched: string[] = [];
  const launch = (source: 'camera' | 'library') => {
    launched.push(source);
    return async () =>
      ({
        canceled: false,
        assets: [{ uri: PICKED, mimeType: 'image/jpeg', width: 10, height: 10 }],
      }) as never;
  };
  const ports = {
    prepare: jest.fn(async () => ({
      uri: ENCODED,
      kind: 'evidence',
      mimeType: 'image/jpeg',
      bytes: 0,
    })),
  } as unknown as UploadPorts;
  // The upload client's shape: it prepares the file, then ends as done.
  const upload = jest.fn(async (picked: never, _limits: never, used: UploadPorts) => {
    await used.prepare(picked, null);
    return { phase: 'done', asset: { media_id: MEDIA } } as unknown as UploadState;
  });
  const submit = jest.fn(async () => CHECK as never);
  const remove = jest.fn();
  const onSent = jest.fn();
  const deps: Partial<IdUploadDeps> = {
    launch,
    ports,
    upload: upload as never,
    submit,
    remove,
    retry: { times: 2, waitMs: 0 },
    ...over,
  };
  const hook = await renderHook(() => useIdUpload(async () => LIMITS, onSent, deps));
  return { hook, launched, upload, submit, remove, onSent };
};

test('a camera photo: sent with its media id, then both files this run wrote are deleted', async () => {
  const { hook, launched, submit, remove, onSent } = await setup();
  await act(() => hook.result.current.start('camera'));
  expect(launched).toEqual(['camera']);
  expect(submit).toHaveBeenCalledWith(MEDIA);
  expect(onSent).toHaveBeenCalledWith(CHECK);
  expect(hook.result.current.state).toEqual({ phase: 'sent', check: CHECK });
  expect(remove.mock.calls.map(([uri]) => uri).sort()).toEqual([ENCODED, PICKED].sort());
});

test('a failed upload still deletes the files', async () => {
  const { hook, remove, submit } = await setup({
    upload: (async () => ({ phase: 'failed', error: refusal('timeout') })) as never,
  });
  await act(() => hook.result.current.start('library'));
  expect(submit).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledWith(PICKED);
});

test('cancelled during the upload: nothing is sent, the screen clears, the files are deleted', async () => {
  let finish: (state: UploadState) => void = () => {};
  const { hook, remove, submit } = await setup({
    upload: (async (picked: never, _l: never, used: UploadPorts) => {
      await used.prepare(picked, null);
      return new Promise<UploadState>((resolve) => {
        finish = resolve;
      });
    }) as never,
  });
  let running: Promise<void> = Promise.resolve();
  await act(async () => {
    running = hook.result.current.start('library');
    await Promise.resolve();
  });
  await act(async () => hook.result.current.cancel());
  expect(hook.result.current.state).toBeNull();
  await act(async () => {
    finish({ phase: 'done', asset: { media_id: MEDIA } } as never);
    await running;
  });
  expect(submit).not.toHaveBeenCalled();
  expect(remove.mock.calls.map(([uri]) => uri).sort()).toEqual([ENCODED, PICKED].sort());
});

test('the submit is tried again while the upload is still processing, then says so', async () => {
  const submit = jest
    .fn()
    .mockRejectedValueOnce(refusal('media_not_ready'))
    .mockResolvedValueOnce(CHECK);
  await expect(
    submitWhenReady(submit, MEDIA, { times: 2, waitMs: 0 }, async () => {}),
  ).resolves.toEqual(CHECK);
  expect(submit).toHaveBeenCalledTimes(2);
  const never = jest.fn().mockRejectedValue(refusal('media_not_ready'));
  await expect(
    submitWhenReady(never, MEDIA, { times: 2, waitMs: 0 }, async () => {}),
  ).rejects.toMatchObject({
    reason: 'media_not_ready',
  });
  expect(never).toHaveBeenCalledTimes(3);
  const other = jest.fn().mockRejectedValue(refusal('illegal_state'));
  await expect(
    submitWhenReady(other, MEDIA, { times: 2, waitMs: 0 }, async () => {}),
  ).rejects.toMatchObject({
    reason: 'illegal_state',
  });
  expect(other).toHaveBeenCalledTimes(1);
});

test('the picker is never asked to keep a copy: no library save, no EXIF, no base64', () => {
  const options = pickerOptions('evidence') as Record<string, unknown>;
  expect(options.exif).toBe(false);
  expect(options.base64).toBe(false);
  expect('saveToPhotos' in options).toBe(false);
});
