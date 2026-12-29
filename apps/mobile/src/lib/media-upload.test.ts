import { AppError, clientError } from './errors';
import {
  checkFile,
  isImageKind,
  isPassThroughKind,
  limitsFromConfig,
  photoResize,
  OFFLINE_WAIT_MS,
  RETRY_DELAYS_MS,
  toHex,
  uploadMedia,
  type MediaAssetState,
  type MediaUpload,
  type PickedFile,
  type UploadLimits,
  type UploadPorts,
  type UploadState,
} from './media-upload';

// MOD-04-MOB-02b (P-0669): the upload pipeline with every port stood in.
const LIMITS: UploadLimits = {
  mimeTypes: { photo: ['image/jpeg', 'image/png'], clip: ['video/mp4'] },
  maxBytes: { photo: 15_728_640, clip: 104_857_600 },
};
const ID = '0190f0f0-0000-7000-8000-0000000000c1';
const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const upload = (expires = '2026-12-18T10:10:00.000Z'): MediaUpload => ({
  media_id: ID,
  url: 'https://r2.example.test/quarantine/x',
  headers: { 'Content-Type': 'image/jpeg', 'Content-Length': '4' },
  expires_at: expires,
});
const ASSET: MediaAssetState = {
  media_id: ID,
  kind: 'photo',
  status: 'processing',
  face_match: 'pending',
  moderation_status: 'pending',
  slot: null,
};
const PHOTO: PickedFile = {
  uri: 'file:///photo.heic',
  kind: 'photo',
  mimeType: 'image/heic',
  width: 4032,
  height: 3024,
};
const refusal = (reason: string, retry: AppError['retry'], status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry,
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const portsWith = (over: Partial<UploadPorts> = {}) => {
  const ports: jest.Mocked<UploadPorts> = {
    prepare: jest.fn(async (file) => ({
      uri: 'file:///prepared.jpg',
      kind: file.kind,
      mimeType: 'image/jpeg',
      bytes: 4,
    })),
    // The smallest JPEG with no metadata segment: SOI, Start of Scan, End of Image.
    readBytes: jest.fn(async () => new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]).buffer),
    sha256: jest.fn(async () => new Uint8Array(32).fill(171).buffer),
    requestUpload: jest.fn(async () => upload()),
    put: jest.fn(async (_upload, _bytes, onProgress) => {
      onProgress(3);
      onProgress(6);
    }),
    complete: jest.fn(async () => ASSET),
    online: jest.fn(() => true),
    waitOnline: jest.fn(async () => {}),
    sleep: jest.fn(async () => {}),
    now: jest.fn(() => NOW),
    ...over,
  } as jest.Mocked<UploadPorts>;
  return ports;
};
const run = async (ports: UploadPorts, file: PickedFile = PHOTO) => {
  const states: UploadState[] = [];
  const last = await uploadMedia(file, LIMITS, ports, (state) => states.push(state));
  return { last, phases: states.map((state) => state.phase), states };
};

describe('the client policy and the limits', () => {
  test('a photo: long edge to 2048 at most, always JPEG 0.85', () => {
    expect(photoResize(4032, 3024)).toEqual({
      resize: { width: 2048 },
      format: 'jpeg',
      compress: 0.85,
    });
    expect(photoResize(3024, 4032).resize).toEqual({ height: 2048 });
    expect(photoResize(1080, 1350).resize).toBeNull();
    expect(photoResize().resize).toBeNull();
  });

  test('the limits come from the public config, or not at all', () => {
    const config = {
      'media.upload.mime_types': { photo: ['image/jpeg'], clip: ['video/mp4'], voice_prompt: [] },
      'media.upload.max_bytes': { photo: 15, clip: 100, voice_prompt: 2 },
    };
    // A voice entry is kept when valid (P-0800); an empty list accepts no type.
    expect(limitsFromConfig(config)).toEqual({
      mimeTypes: { photo: ['image/jpeg'], clip: ['video/mp4'], voice_prompt: [] },
      maxBytes: { photo: 15, clip: 100, voice_prompt: 2 },
    });
    expect(limitsFromConfig({})).toBeNull();
    expect(limitsFromConfig({ ...config, 'media.upload.max_bytes': { photo: 15 } })).toBeNull();
    expect(
      limitsFromConfig({ ...config, 'media.upload.mime_types': { photo: [1], clip: [] } }),
    ).toBeNull();
    expect(limitsFromConfig({ ...config, 'media.upload.max_bytes': [] })).toBeNull();
  });

  test('a file is checked before any call: type, size, a clip over 30 s', () => {
    const file = { uri: 'f', kind: 'photo' as const, mimeType: 'image/jpeg', bytes: 10 };
    expect(checkFile(file, LIMITS)).toBeNull();
    expect(checkFile({ ...file, mimeType: 'image/gif' }, LIMITS)).toEqual({
      reason: 'unsupported_type',
    });
    expect(checkFile({ ...file, bytes: 15_728_641 }, LIMITS)).toEqual({
      reason: 'too_large',
      limit: 15_728_640,
    });
    const clip = { uri: 'c', kind: 'clip' as const, mimeType: 'video/mp4', bytes: 10 };
    expect(checkFile({ ...clip, durationMs: 30_000 }, LIMITS)).toBeNull();
    expect(checkFile({ ...clip, durationMs: 30_001 }, LIMITS)).toEqual({
      reason: 'too_long',
      limit: 30_000,
    });
  });

  test('a digest reads as 64 lower-case hex characters', () => {
    expect(toHex(new Uint8Array([0, 15, 171, 255]).buffer)).toBe('000fabff');
    expect(toHex(new Uint8Array(32).fill(171).buffer)).toHaveLength(64);
  });
});

describe('uploadMedia', () => {
  test('P4 and GD4 (P-0924): the declaration names the plan being bought', async () => {
    const ports = portsWith();
    await uploadMedia(PHOTO, LIMITS, ports, () => undefined, 'premium');
    expect(ports.requestUpload).toHaveBeenCalledWith({
      kind: 'photo',
      mime_type: 'image/jpeg',
      bytes: 6,
      sha256: 'ab'.repeat(32),
      upgrade_plan: 'premium',
    });
  });

  test('prepares, declares the hash, sends with progress, finishes', async () => {
    const ports = portsWith();
    const { last, phases, states } = await run(ports);
    expect(ports.prepare).toHaveBeenCalledWith(PHOTO, photoResize(4032, 3024));
    expect(ports.requestUpload).toHaveBeenCalledWith({
      kind: 'photo',
      mime_type: 'image/jpeg',
      bytes: 6,
      sha256: 'ab'.repeat(32),
    });
    expect(phases).toEqual([
      'preparing',
      'uploading',
      'uploading',
      'uploading',
      'finishing',
      'done',
    ]);
    expect(states.filter((s) => s.phase === 'uploading')).toEqual([
      { phase: 'uploading', progress: 0 },
      { phase: 'uploading', progress: 0.5 },
      { phase: 'uploading', progress: 1 },
    ]);
    expect(ports.complete).toHaveBeenCalledWith(ID);
    expect(last).toEqual({ phase: 'done', asset: ASSET });
  });

  test('a clip goes as picked: no resize', async () => {
    const ports = portsWith({
      prepare: jest.fn(async (file) => ({
        uri: file.uri,
        kind: 'clip' as const,
        mimeType: 'video/mp4',
        bytes: 9,
        durationMs: 12_000,
      })),
    });
    const clip: PickedFile = {
      uri: 'file:///clip.mp4',
      kind: 'clip',
      mimeType: 'video/mp4',
      durationMs: 12_000,
    };
    expect((await run(ports, clip)).last.phase).toBe('done');
    expect(ports.prepare).toHaveBeenCalledWith(clip, null);
  });

  test('a file the limits refuse is neither hashed nor declared', async () => {
    const ports = portsWith({
      prepare: jest.fn(async () => ({
        uri: 'u',
        kind: 'photo' as const,
        mimeType: 'image/gif',
        bytes: 4,
      })),
    });
    const { last } = await run(ports);
    expect(last).toEqual({ phase: 'refused', refusal: { reason: 'unsupported_type' } });
    expect(ports.sha256).not.toHaveBeenCalled();
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });

  test('a dropped connection is tried again after 1, 2 s, then succeeds', async () => {
    const put = jest
      .fn<Promise<void>, Parameters<UploadPorts['put']>>()
      .mockRejectedValueOnce(clientError('no_connection'))
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValue();
    const ports = portsWith({ put });
    expect((await run(ports)).last.phase).toBe('done');
    expect(put).toHaveBeenCalledTimes(3);
    expect(ports.sleep.mock.calls).toEqual([[1000], [2000]]);
  });

  // P-1053 (TRX-829): the URL is create-only. When the first PUT stores the file but its answer is
  // lost, the retry gets 412, which `xhrPut` resolves (media-upload-ports.test.ts). Safe only
  // because `complete` re-verifies the stored file's hash, which is called once here.
  test('P-1053: a PUT whose answer was lost is tried again; the retry (412: already stored) goes on to complete once', async () => {
    const put = jest
      .fn<Promise<void>, Parameters<UploadPorts['put']>>()
      .mockRejectedValueOnce(clientError('no_connection'))
      .mockResolvedValueOnce();
    const ports = portsWith({ put });
    expect((await run(ports)).last.phase).toBe('done');
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[1]?.[0]).toBe(put.mock.calls[0]?.[0]);
    expect(ports.complete).toHaveBeenCalledTimes(1);
  });

  test('offline, it waits for the connection before each try', async () => {
    const online = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const ports = portsWith({ online });
    expect((await run(ports)).last.phase).toBe('done');
    expect(ports.waitOnline).toHaveBeenCalledTimes(1);
  });

  test('P-1185: offline for longer than OFFLINE_WAIT_MS, it fails as no_connection and lets the wait go', async () => {
    let waitSignal: AbortSignal | undefined;
    const ports = portsWith({
      online: jest.fn(() => false),
      waitOnline: jest.fn((signal?: AbortSignal) => {
        waitSignal = signal;
        return new Promise<void>(() => undefined);
      }),
    });
    const { last } = await run(ports);
    expect(last).toMatchObject({ phase: 'failed', error: { reason: 'no_connection' } });
    expect(ports.sleep).toHaveBeenCalledWith(OFFLINE_WAIT_MS, expect.any(AbortSignal));
    expect(waitSignal?.aborted).toBe(true);
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });

  test('P-1185: back online within OFFLINE_WAIT_MS, it goes on', async () => {
    const online = jest.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const ports = portsWith({
      online,
      sleep: jest.fn(() => new Promise<void>(() => undefined)),
    });
    expect((await run(ports)).last.phase).toBe('done');
  });

  test('P-1185: Cancel while waiting for the connection stops it, and nothing more is reported', async () => {
    const stop = new AbortController();
    const ports = portsWith({
      online: jest.fn(() => false),
      waitOnline: jest.fn(
        (signal?: AbortSignal) =>
          new Promise<void>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      ),
      sleep: jest.fn(() => new Promise<void>(() => undefined)),
    });
    const states: UploadState[] = [];
    const going = uploadMedia(
      PHOTO,
      LIMITS,
      ports,
      (state) => states.push(state),
      undefined,
      stop.signal,
    );
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const seen = states.length;
    stop.abort();
    expect((await going).phase).toBe('failed');
    expect(states).toHaveLength(seen);
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });

  test('P-1185: Cancel during the PUT stops it there: no finish, nothing more reported', async () => {
    const stop = new AbortController();
    const put = jest.fn(
      (_upload: unknown, _bytes: unknown, _progress: unknown, signal?: AbortSignal) =>
        new Promise<void>((_, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
          stop.abort();
        }),
    );
    const ports = portsWith({ put: put as never });
    const states: UploadState[] = [];
    const last = await uploadMedia(
      PHOTO,
      LIMITS,
      ports,
      (state) => states.push(state),
      undefined,
      stop.signal,
    );
    expect(last.phase).toBe('failed');
    expect(put.mock.calls[0]?.[3]).toBe(stop.signal);
    expect(states.map((state) => state.phase)).not.toContain('failed');
    expect(states.map((state) => state.phase)).not.toContain('finishing');
    expect(ports.complete).not.toHaveBeenCalled();
    expect(ports.sleep).not.toHaveBeenCalled();
  });

  test('after four waits it gives up with the network error', async () => {
    const ports = portsWith({ complete: jest.fn().mockRejectedValue(clientError('timeout')) });
    const { last } = await run(ports);
    expect(last).toMatchObject({ phase: 'failed', error: { reason: 'timeout' } });
    expect(ports.complete).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    expect(ports.sleep.mock.calls.map(([ms]) => ms)).toEqual([...RETRY_DELAYS_MS]);
  });

  test('a refusal is final: no second try (the plan cap, consent)', async () => {
    for (const error of [
      refusal('entitlement', 'upgrade', 403),
      refusal('consent_missing', 'fix', 403),
      refusal('payload_too_large', 'fix', 413),
    ]) {
      const ports = portsWith({ requestUpload: jest.fn().mockRejectedValue(error) });
      const { last } = await run(ports);
      expect(last).toEqual({ phase: 'failed', error });
      expect(ports.requestUpload).toHaveBeenCalledTimes(1);
      expect(ports.put).not.toHaveBeenCalled();
    }
  });

  test('an expired URL is asked for again before the PUT', async () => {
    const requestUpload = jest
      .fn()
      .mockResolvedValueOnce(upload('2026-12-18T09:59:59.000Z'))
      .mockResolvedValue(upload());
    const ports = portsWith({ requestUpload });
    expect((await run(ports)).last.phase).toBe('done');
    expect(requestUpload).toHaveBeenCalledTimes(2);
    expect(ports.put.mock.calls[0]![0].expires_at).toBe('2026-12-18T10:10:00.000Z');
  });

  test('a mismatched upload is sent once more, then fails', async () => {
    const mismatch = refusal('upload_mismatch', 'fix', 409);
    const once = portsWith({
      complete: jest.fn().mockRejectedValueOnce(mismatch).mockResolvedValue(ASSET),
    });
    expect((await run(once)).last.phase).toBe('done');
    expect(once.put).toHaveBeenCalledTimes(2);

    const twice = portsWith({ complete: jest.fn().mockRejectedValue(mismatch) });
    expect((await run(twice)).last).toEqual({ phase: 'failed', error: mismatch });
    expect(twice.put).toHaveBeenCalledTimes(2);
  });

  test('the size declared and checked is the bytes as read, not what prepare reported', async () => {
    const ports = portsWith({
      prepare: jest.fn(async () => ({
        uri: 'u',
        kind: 'photo' as const,
        mimeType: 'image/jpeg',
        bytes: 999,
      })),
    });
    expect((await run(ports)).last.phase).toBe('done');
    expect(ports.requestUpload.mock.calls[0]![0].bytes).toBe(6);

    const big = portsWith({
      prepare: jest.fn(async () => ({
        uri: 'u',
        kind: 'photo' as const,
        mimeType: 'image/jpeg',
        bytes: 1,
      })),
      // A JPEG header with no metadata, then image data, one byte over the limit.
      readBytes: jest.fn(async () => {
        const big = new Uint8Array(15_728_641);
        big.set([0xff, 0xd8, 0xff, 0xda]);
        big.set([0xff, 0xd9], big.length - 2);
        return big.buffer;
      }),
    });
    expect((await run(big)).last).toEqual({
      phase: 'refused',
      refusal: { reason: 'too_large', limit: 15_728_640 },
    });
    expect(big.requestUpload).not.toHaveBeenCalled();
  });

  test('a PUT the store refuses (403, a clock behind the expiry) gets one fresh URL', async () => {
    const refused = clientError('bad_response', { status: 403 });
    const once = portsWith({
      put: jest.fn().mockRejectedValueOnce(refused).mockResolvedValue(undefined),
    });
    expect((await run(once)).last.phase).toBe('done');
    expect(once.requestUpload).toHaveBeenCalledTimes(2);

    const twice = portsWith({ put: jest.fn().mockRejectedValue(refused) });
    expect((await run(twice)).last).toEqual({ phase: 'failed', error: refused });
    expect(twice.requestUpload).toHaveBeenCalledTimes(2);
    expect(twice.put).toHaveBeenCalledTimes(2);
  });

  test('a file that cannot be prepared is refused as unreadable, with no call', async () => {
    const ports = portsWith({ prepare: jest.fn().mockRejectedValue(new Error('no manipulator')) });
    expect((await run(ports)).last).toEqual({
      phase: 'refused',
      refusal: { reason: 'unreadable' },
    });
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });
});

describe('evidence: a report screenshot (P-0749)', () => {
  const SHOT: PickedFile = {
    uri: 'file:///screenshot.png',
    kind: 'evidence',
    mimeType: 'image/png',
    width: 1290,
    height: 2796,
  };
  const WITH_EVIDENCE: UploadLimits = {
    mimeTypes: { ...LIMITS.mimeTypes, evidence: ['image/jpeg', 'image/png'] },
    maxBytes: { ...LIMITS.maxBytes, evidence: 10_485_760 },
  };

  test('its limits are optional in config, kept only when both entries are valid', () => {
    const base = {
      'media.upload.mime_types': { photo: ['image/jpeg'], clip: ['video/mp4'] },
      'media.upload.max_bytes': { photo: 15, clip: 100 },
    };
    expect(limitsFromConfig(base)?.mimeTypes.evidence).toBeUndefined();
    const full = {
      'media.upload.mime_types': { ...base['media.upload.mime_types'], evidence: ['image/jpeg'] },
      'media.upload.max_bytes': { ...base['media.upload.max_bytes'], evidence: 10 },
    };
    expect(limitsFromConfig(full)).toMatchObject({
      mimeTypes: { evidence: ['image/jpeg'] },
      maxBytes: { evidence: 10 },
    });
    expect(
      limitsFromConfig({
        ...full,
        'media.upload.max_bytes': { ...full['media.upload.max_bytes'], evidence: 0 },
      })?.mimeTypes.evidence,
    ).toBeUndefined();
  });

  test('without evidence limits it is refused as unavailable, before any call', async () => {
    const ports = portsWith();
    const last = await uploadMedia(SHOT, LIMITS, ports);
    expect(last).toEqual({ phase: 'refused', refusal: { reason: 'unavailable' } });
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });

  test('like a photo: resized and re-encoded, metadata cut, declared as evidence', async () => {
    // A JPEG with an APP1 (EXIF) segment: SOI, APP1 of 4 bytes, SOS, EOI.
    const withExif = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe1, 0x00, 0x04, 0x45, 0x78, 0xff, 0xda, 0xff, 0xd9,
    ]);
    const ports = portsWith({ readBytes: jest.fn(async () => withExif.buffer) });
    const last = await uploadMedia(SHOT, WITH_EVIDENCE, ports);
    expect(ports.prepare).toHaveBeenCalledWith(SHOT, photoResize(1290, 2796));
    expect(ports.requestUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'evidence', mime_type: 'image/jpeg', bytes: 6 }),
    );
    const sent = new Uint8Array(jest.mocked(ports.put).mock.calls[0]![1]);
    expect(Array.from(sent)).toEqual([0xff, 0xd8, 0xff, 0xda, 0xff, 0xd9]);
    expect(last.phase).toBe('done');
  });
});

describe('voice_prompt: a recorded answer (P-0800)', () => {
  const VOICE: PickedFile = {
    uri: 'file:///answer.m4a',
    kind: 'voice_prompt',
    mimeType: 'audio/mp4',
    durationMs: 12_000,
  };
  const WITH_VOICE: UploadLimits = {
    mimeTypes: { ...LIMITS.mimeTypes, voice_prompt: ['audio/mp4'] },
    maxBytes: { ...LIMITS.maxBytes, voice_prompt: 2_097_152 },
  };

  test('sent as recorded (no image handling), declared as voice_prompt', async () => {
    const bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
    const ports = portsWith({
      prepare: jest.fn(async (file) => ({
        uri: file.uri,
        kind: file.kind,
        mimeType: file.mimeType,
        bytes: 0,
      })),
      readBytes: jest.fn(async () => bytes.buffer),
    });
    const last = await uploadMedia(VOICE, WITH_VOICE, ports);
    expect(ports.prepare).toHaveBeenCalledWith(VOICE, null);
    expect(ports.requestUpload).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'voice_prompt', mime_type: 'audio/mp4', bytes: 8 }),
    );
    expect(Array.from(new Uint8Array(jest.mocked(ports.put).mock.calls[0]![1]))).toEqual(
      Array.from(bytes),
    );
    expect(last.phase).toBe('done');
  });

  test('over the 20 s schema ceiling, or with no voice limits, refused before any call', async () => {
    const long = { ...VOICE, durationMs: 20_001 };
    const prepare = jest.fn(async (file: PickedFile) => ({
      uri: file.uri,
      kind: file.kind,
      mimeType: file.mimeType,
      bytes: 0,
      durationMs: file.durationMs,
    }));
    const ports = portsWith({ prepare });
    expect(await uploadMedia(long, WITH_VOICE, ports)).toEqual({
      phase: 'refused',
      refusal: { reason: 'too_long', limit: 20_000 },
    });
    expect(await uploadMedia(VOICE, LIMITS, portsWith({ prepare }))).toEqual({
      phase: 'refused',
      refusal: { reason: 'unavailable' },
    });
    expect(ports.requestUpload).not.toHaveBeenCalled();
  });
});

describe('the messaging kinds (P-0817)', () => {
  test('each keeps its own optional limits; a missing or malformed entry is dropped', () => {
    const limits = limitsFromConfig({
      'media.upload.mime_types': {
        photo: ['image/jpeg'],
        clip: ['video/mp4'],
        chat_image: ['image/jpeg', 'image/heic'],
        chat_voice: ['audio/mp4'],
        voice_intro: 'audio/mp4',
      },
      'media.upload.max_bytes': {
        photo: 15,
        clip: 100,
        chat_image: 15_728_640,
        chat_voice: 2_097_152,
        voice_intro: 2_097_152,
      },
    });
    expect(limits?.mimeTypes.chat_image).toEqual(['image/jpeg', 'image/heic']);
    expect(limits?.maxBytes.chat_image).toBe(15_728_640);
    expect(limits?.mimeTypes.chat_voice).toEqual(['audio/mp4']);
    expect(limits?.mimeTypes.voice_intro).toBeUndefined();
    expect(limits?.maxBytes.voice_intro).toBeUndefined();
  });

  test('a chat image is an image: re-encoded and its metadata cut; voice notes are not', () => {
    expect(isImageKind('chat_image')).toBe(true);
    expect(isPassThroughKind('chat_image')).toBe(false);
    expect(isImageKind('chat_voice')).toBe(false);
    expect(isPassThroughKind('chat_voice')).toBe(true);
    expect(isPassThroughKind('voice_intro')).toBe(true);
  });

  test('a chat image without its limits is unavailable, never sent', () => {
    expect(
      checkFile(
        { uri: 'file:///x.jpg', kind: 'chat_image', mimeType: 'image/jpeg', bytes: 10 },
        LIMITS,
      ),
    ).toEqual({ reason: 'unavailable' });
  });
});
