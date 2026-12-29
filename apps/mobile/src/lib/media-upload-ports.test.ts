import { digest } from 'expo-crypto';
import type { AppError } from './errors';
import { PUT_TIMEOUT_MS, createUploadPorts, xhrPut, type UploadClient } from './media-upload-ports';
import { useNetworkStore } from './network';

// MOD-04-MOB-02b (P-0669): the device ports, with the API, the PUT, fetch and the hash stood in.
const mockSave = jest.fn(async () => ({ uri: 'file:///re-encoded.jpg', width: 1, height: 1 }));
const mockManipulate = jest.fn((_uri: string) => ({
  resize: jest.fn(),
  renderAsync: jest.fn(async () => ({ saveAsync: mockSave, release: jest.fn() })),
  release: jest.fn(),
}));
jest.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: (uri: string) => mockManipulate(uri) },
  SaveFormat: { JPEG: 'jpeg' },
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' },
}));
jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digest: jest.fn(async () => new Uint8Array([1]).buffer),
}));

const ID = '0190f0f0-0000-7000-8000-0000000000c1';
const UPLOAD = {
  media_id: ID,
  url: 'https://r2.example.test/quarantine/x',
  headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '4' },
  expires_at: '2026-12-18T10:10:00.000Z',
};
const ASSET = {
  media_id: ID,
  kind: 'photo',
  status: 'processing',
  face_match: 'pending',
  moderation_status: 'pending',
  slot: null,
};

/** A stand-in XMLHttpRequest: each test decides how the request ends. */
class FakeXhr {
  static last: FakeXhr;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  status = 0;
  timeout = 0;
  body: unknown;
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
}
const realXhr = global.XMLHttpRequest;
beforeAll(() => {
  global.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
});
afterAll(() => {
  global.XMLHttpRequest = realXhr;
});

describe('xhrPut', () => {
  const body = new Uint8Array([1, 2, 3, 4]).buffer;

  test('sends the signed headers but the length, with progress; 2xx resolves', async () => {
    const sent: number[] = [];
    const done = xhrPut(UPLOAD.url, UPLOAD.headers, body, (n) => sent.push(n));
    const request = FakeXhr.last;
    expect([request.method, request.url, request.headers, request.body]).toEqual([
      'PUT',
      UPLOAD.url,
      { 'Content-Type': 'image/jpeg' },
      body,
    ]);
    request.upload.onprogress!({ loaded: 2 });
    request.status = 200;
    request.onload!();
    await expect(done).resolves.toBeUndefined();
    expect(sent).toEqual([2]);
  });

  // P-1053 (TRX-829): the presign is create-only; every returned header, If-None-Match included,
  // is sent, and a 412 (the file landed on an earlier attempt) is not a failure.
  test('P-1053: every returned header is sent, If-None-Match included; a 412 resolves', async () => {
    const headers = { 'Content-Type': 'image/jpeg', 'If-None-Match': '*', 'Content-Length': '4' };
    const done = xhrPut(UPLOAD.url, headers, body, () => {});
    const request = FakeXhr.last;
    expect(request.headers).toEqual({ 'Content-Type': 'image/jpeg', 'If-None-Match': '*' });
    request.status = 412;
    request.onload!();
    await expect(done).resolves.toBeUndefined();
  });

  test('a 5xx or a dropped connection may be tried again; a 4xx or unreadable may not', async () => {
    const ends = async (finish: (request: FakeXhr) => void) => {
      const done = xhrPut(UPLOAD.url, {}, body, () => {});
      finish(FakeXhr.last);
      return done.catch((error: AppError) => [error.reason, error.retry, error.status]);
    };
    expect(await ends((r) => ((r.status = 503), r.onload!()))).toEqual([
      'no_connection',
      'backoff',
      503,
    ]);
    expect(await ends((r) => ((r.status = 403), r.onload!()))).toEqual([
      'bad_response',
      'never',
      403,
    ]);
    expect(await ends((r) => r.onerror!())).toEqual(['no_connection', 'backoff', null]);
    expect(await ends((r) => r.ontimeout!())).toEqual(['timeout', 'backoff', null]);
  });

  // P-1013 (TRX-789) M21: without a timeout a stalled PUT never ends, so `ontimeout` never fires.
  test('a stalled PUT has a timeout, so it ends as a timeout that may be tried again', async () => {
    const done = xhrPut(UPLOAD.url, {}, body, () => {});
    expect(FakeXhr.last.timeout).toBe(PUT_TIMEOUT_MS);
    expect(PUT_TIMEOUT_MS).toBeGreaterThan(0);
    FakeXhr.last.ontimeout!();
    await expect(done).rejects.toMatchObject({ reason: 'timeout' });
  });
});

describe('createUploadPorts', () => {
  const client = (data: unknown) =>
    ({ POST: jest.fn(async () => ({ data })) }) satisfies UploadClient;

  test('the upload URL and the finish go through the member API', async () => {
    const asking = client(UPLOAD);
    const body = {
      kind: 'photo' as const,
      mime_type: 'image/jpeg',
      bytes: 4,
      sha256: 'ab'.repeat(32),
    };
    expect(await createUploadPorts(asking).requestUpload(body)).toEqual(UPLOAD);
    expect(asking.POST).toHaveBeenCalledWith('/v1/media/upload-url', { body });

    const finishing = client(ASSET);
    expect(await createUploadPorts(finishing).complete(ID)).toEqual(ASSET);
    expect(finishing.POST).toHaveBeenCalledWith('/v1/media/{id}/complete', {
      params: { path: { id: ID } },
    });
  });

  test('the PUT, the bytes and the hash', async () => {
    const put = jest.fn(async () => {});
    const ports = createUploadPorts(client(null), put);
    const progress = jest.fn();
    await ports.put(UPLOAD, new ArrayBuffer(4), progress);
    expect(put).toHaveBeenCalledWith(
      UPLOAD.url,
      UPLOAD.headers,
      new ArrayBuffer(4),
      progress,
      undefined,
    );

    const bytes = new Uint8Array([9]).buffer;
    global.fetch = jest.fn(async () => ({
      arrayBuffer: async () => bytes,
    })) as unknown as typeof fetch;
    expect(await ports.readBytes('file:///p.jpg')).toBe(bytes);
    expect(global.fetch).toHaveBeenCalledWith('file:///p.jpg');
    await ports.sha256(bytes);
    expect(digest).toHaveBeenCalledWith('SHA-256', bytes);
  });

  test('preparing re-encodes every photo through the image manipulator (P-0668)', async () => {
    const ports = createUploadPorts(client(null));
    expect(
      await ports.prepare(
        { uri: 'file:///small.jpg', kind: 'photo', mimeType: 'image/jpeg' },
        null,
      ),
    ).toEqual({ uri: 'file:///re-encoded.jpg', kind: 'photo', mimeType: 'image/jpeg', bytes: 0 });
    expect(mockManipulate).toHaveBeenCalledWith('file:///small.jpg');
    expect(mockSave).toHaveBeenCalledWith({ format: 'jpeg', compress: 0.85, base64: false });
  });

  test('online follows the network store, and waiting resolves when it is back', async () => {
    const ports = createUploadPorts(client(null));
    useNetworkStore.setState({ online: false });
    expect(ports.online()).toBe(false);
    const back = ports.waitOnline();
    useNetworkStore.setState({ online: false });
    useNetworkStore.setState({ online: true });
    await expect(back).resolves.toBeUndefined();
    expect(ports.online()).toBe(true);
    useNetworkStore.setState({ online: null });
    expect(ports.online()).toBe(true);
  });

  test('waiting resolves at once when the connection is already back', async () => {
    const ports = createUploadPorts(client(null));
    useNetworkStore.setState({ online: true });
    await expect(ports.waitOnline()).resolves.toBeUndefined();
  });

  test('sleep waits, and now is the clock', async () => {
    jest.useFakeTimers();
    const ports = createUploadPorts(client(null));
    const slept = ports.sleep(1000);
    jest.advanceTimersByTime(1000);
    await expect(slept).resolves.toBeUndefined();
    jest.useRealTimers();
    expect(Math.abs(ports.now() - Date.now())).toBeLessThan(1000);
  });
});

describe('P-1185 (TRX-959): Cancel', () => {
  const client = (data: unknown) =>
    ({ POST: jest.fn(async () => ({ data })) }) satisfies UploadClient;
  const body = new Uint8Array([1, 2, 3, 4]).buffer;

  test('stops a PUT under way, and one already cancelled is never sent', async () => {
    const stop = new AbortController();
    const sent = xhrPut('https://r2.test/k', {}, body, () => {}, stop.signal);
    stop.abort();
    expect(FakeXhr.last.aborted).toBe(true);
    await expect(sent).rejects.toThrow('aborted');
    const before = FakeXhr.last;
    await expect(xhrPut('https://r2.test/k', {}, body, () => {}, stop.signal)).rejects.toThrow(
      'aborted',
    );
    expect(FakeXhr.last).toBe(before);
  });

  test('stops the wait for the connection and lets its listener go', async () => {
    const ports = createUploadPorts(client(null));
    useNetworkStore.setState({ online: false });
    const stop = new AbortController();
    const waiting = ports.waitOnline(stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow('aborted');
    // The listener is gone: coming back online later wakes nothing (and throws nothing).
    useNetworkStore.setState({ online: true });
    await expect(ports.waitOnline(AbortSignal.abort())).rejects.toThrow('aborted');
  });

  test('a stopped wait unsubscribes from the network store', async () => {
    const ports = createUploadPorts(client(null));
    useNetworkStore.setState({ online: false });
    const real = useNetworkStore.subscribe;
    const unsubscribe = jest.fn();
    const spy = jest.spyOn(useNetworkStore, 'subscribe').mockImplementation((listener) => {
      const stop = real(listener);
      unsubscribe.mockImplementation(stop);
      return unsubscribe;
    });
    const stop = new AbortController();
    const waiting = ports.waitOnline(stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow('aborted');
    expect(unsubscribe).toHaveBeenCalled();
    spy.mockRestore();
  });

  test('stops a sleep early, and lets its timer go', async () => {
    jest.useFakeTimers();
    const ports = createUploadPorts(client(null));
    const stop = new AbortController();
    const slept = ports.sleep(60_000, stop.signal);
    stop.abort();
    await expect(slept).rejects.toThrow('aborted');
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
});
