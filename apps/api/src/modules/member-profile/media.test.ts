import { describe, expect, test } from 'bun:test';
import {
  MEDIA_PROCESS_JOB,
  MEDIA_UPLOAD_KINDS,
  MediaProcessJobSchema,
  MediaUploadRequestSchema,
} from '@1minitman/contracts';
import { Glob } from 'bun';
import { createMemberGuards, type MemberAuthPorts } from '../../platform/auth';
import { requestContext } from '../../platform/http/middleware';
import { errorHandler, notFoundHandler } from '../../platform/http/problem';
import { createRouter, type Router } from '../../platform/http/router';
import { createLogger } from '../../platform/logger';
import {
  createMemoryRateLimiter,
  createPolicyStore,
  staticPolicySource,
} from '../../platform/rate-limit';
import { pendingRowMediaQueue } from './application/media';
import {
  isSlotted,
  limitsOfKind,
  hasSignature,
  matchesSignature,
  PDF_SANITISER_READY,
  pdfEvidenceRefused,
  MAX_SLOTS,
  parseUploadLimits,
  planMain,
  planOrder,
  sameOrder,
  slotsOf,
  urlTtlSeconds,
  wholeNumber,
  type SlotRef,
} from './domain/media';
import { mountMediaRoutes } from './http/media-routes';

// MOD-04-API-04: the pure media rules, and the routes before a service is wired. The behaviour
// on PostgreSQL and the storage stand-in is in media.integration.test.ts.

const TYPES = {
  photo: ['image/jpeg', 'image/png'],
  clip: ['video/mp4'],
  voice_prompt: ['audio/ogg'],
};
const SIZES = { photo: 100, clip: 200, voice_prompt: 50 };

describe('parseUploadLimits (GAP-MOD04-10)', () => {
  test('P-0803: voice_intro, chat_voice and chat_image are upload kinds with their own optional limits; missing or malformed, only that kind has none', () => {
    const request = { mime_type: 'audio/ogg', bytes: 100, sha256: 'a'.repeat(64) };
    for (const kind of ['voice_intro', 'chat_voice', 'chat_image'] as const) {
      expect(MEDIA_UPLOAD_KINDS as readonly string[]).toContain(kind);
      expect(MediaUploadRequestSchema.safeParse({ ...request, kind }).success).toBe(true);
    }
    const limits = parseUploadLimits(
      { ...TYPES, voice_intro: [' Audio/MP4 ', 'audio/ogg'], chat_image: 'image/jpeg' },
      { ...SIZES, voice_intro: 2_097_152, chat_voice: 5, chat_image: 10 },
    )!;
    expect(limitsOfKind(limits, 'voice_intro')).toEqual({
      mimeTypes: ['audio/mp4', 'audio/ogg'],
      maxBytes: 2_097_152,
    });
    // chat_voice has no types and chat_image a malformed list: each alone answers 503.
    expect(limitsOfKind(limits, 'chat_voice')).toBeNull();
    expect(limitsOfKind(limits, 'chat_image')).toBeNull();
    expect(limitsOfKind(limits, 'photo')).toEqual({ mimeTypes: TYPES.photo, maxBytes: 100 });
    // None takes a profile slot, so no cap and no biometric consent applies (as for evidence).
    expect(isSlotted('voice_intro') || isSlotted('chat_voice') || isSlotted('chat_image')).toBe(
      false,
    );
  });

  test('GAP-MOD08-58 (MOD-08 rule 4): the upload URL is the API’s only writer of media_assets, so an uploaded intro or chat asset exists only as media.process leaves it', async () => {
    const writers: string[] = [];
    const root = new URL('../../', import.meta.url).pathname;
    for await (const path of new Glob('**/*.ts').scan(root)) {
      if (path.endsWith('.test.ts')) continue;
      if (/INSERT\s+INTO\s+media_assets\b/.test(await Bun.file(`${root}${path}`).text())) {
        writers.push(path);
      }
    }
    expect(writers).toEqual(['modules/member-profile/infrastructure/media-store.ts']);
  });

  test('reads both keys, lower-cases the types and holds a size at the schema ceiling', () => {
    expect(
      parseUploadLimits({ ...TYPES, photo: [' IMAGE/JPEG '] }, { ...SIZES, clip: 500_000_000 }),
    ).toEqual({
      mimeTypes: { ...TYPES, photo: ['image/jpeg'] },
      maxBytes: { ...SIZES, clip: 104_857_600 },
      evidence: null,
      messaging: { voice_intro: null, chat_voice: null, chat_image: null },
    });
  });

  test('evidence (P-0503): its own optional entries; missing or malformed, only evidence has none', () => {
    const withEvidence = parseUploadLimits(
      { ...TYPES, evidence: [' Application/PDF ', 'image/jpeg'] },
      { ...SIZES, evidence: 500_000_000 },
    );
    expect(withEvidence?.evidence).toEqual({
      mimeTypes: ['application/pdf', 'image/jpeg'],
      maxBytes: 104_857_600,
    });
    expect(limitsOfKind(withEvidence!, 'evidence')).toEqual(withEvidence!.evidence);
    expect(limitsOfKind(withEvidence!, 'clip')).toEqual({ mimeTypes: TYPES.clip, maxBytes: 200 });
    for (const [types, sizes] of [
      [TYPES, SIZES],
      [{ ...TYPES, evidence: ['image/jpeg'] }, SIZES],
      [
        { ...TYPES, evidence: 'image/jpeg' },
        { ...SIZES, evidence: 10 },
      ],
      [
        { ...TYPES, evidence: ['image/jpeg'] },
        { ...SIZES, evidence: 0 },
      ],
    ] as const) {
      const limits = parseUploadLimits(types, sizes);
      expect({ photo: limits?.maxBytes.photo, evidence: limits?.evidence }).toEqual({
        photo: 100,
        evidence: null,
      });
      expect(limitsOfKind(limits!, 'evidence')).toBeNull();
    }
  });

  test('a key not set, a kind missing or a value of the wrong shape is no limits at all', () => {
    expect(parseUploadLimits(null, SIZES)).toBeNull();
    expect(parseUploadLimits(TYPES, [1, 2])).toBeNull();
    expect(parseUploadLimits({ photo: TYPES.photo, clip: TYPES.clip }, SIZES)).toBeNull();
    expect(parseUploadLimits({ ...TYPES, clip: 'video/mp4' }, SIZES)).toBeNull();
    expect(parseUploadLimits({ ...TYPES, clip: [1] }, SIZES)).toBeNull();
    expect(parseUploadLimits(TYPES, { ...SIZES, photo: 0 })).toBeNull();
    expect(parseUploadLimits(TYPES, { ...SIZES, photo: 1.5 })).toBeNull();
    expect(parseUploadLimits(TYPES, { ...SIZES, photo: '100' })).toBeNull();
  });
});

describe('config numbers', () => {
  test('wholeNumber takes a whole number at or above its floor, else the fallback', () => {
    expect(wholeNumber(10, 3)).toBe(10);
    expect(wholeNumber(0, 3)).toBe(0);
    expect(wholeNumber(0, 3, 1)).toBe(3);
    expect(wholeNumber(null, 3)).toBe(3);
    expect(wholeNumber(2.5, 3)).toBe(3);
  });

  test('urlTtlSeconds stays inside 60–3600', () => {
    expect(urlTtlSeconds(600, 900)).toBe(600);
    expect(urlTtlSeconds(5, 900)).toBe(60);
    expect(urlTtlSeconds(99_999, 900)).toBe(3600);
    expect(urlTtlSeconds(undefined, 900)).toBe(900);
  });
});

const slot = (media_id: string, kind: 'photo' | 'clip', position: number, is_main = false) =>
  ({ media_id, kind, position, is_main }) satisfies SlotRef;
const SLOTS = [
  slot('p1', 'photo', 1, true),
  slot('c1', 'clip', 1),
  slot('p2', 'photo', 2),
  slot('p3', 'photo', 3),
  slot('c2', 'clip', 2),
];

describe('slot arithmetic', () => {
  test('isSlotted: photos and clips take slots, voice prompts none; 20 slots at most', () => {
    expect([isSlotted('photo'), isSlotted('clip'), isSlotted('voice_prompt')]).toEqual([
      true,
      true,
      false,
    ]);
    expect(MAX_SLOTS).toBe(20);
  });

  test('slotsOf lists one kind by position; sameOrder compares with a list of ids', () => {
    const photos = slotsOf([...SLOTS].reverse(), 'photo');
    expect(photos.map((s) => s.media_id)).toEqual(['p1', 'p2', 'p3']);
    expect(sameOrder(photos, ['p1', 'p2', 'p3'])).toBe(true);
    expect(sameOrder(photos, ['p1', 'p3', 'p2'])).toBe(false);
    expect(sameOrder(photos, ['p1', 'p2'])).toBe(false);
  });

  test('planOrder splits the order per kind and keeps the main photo first (rule 11)', () => {
    expect(planOrder(SLOTS, ['c2', 'p1', 'p3', 'c1', 'p2'])).toEqual({
      outcome: 'ok',
      photo: ['p1', 'p3', 'p2'],
      clip: ['c2', 'c1'],
    });
    expect(planOrder(SLOTS, ['p2', 'p1', 'p3', 'c1', 'c2'])).toEqual({ outcome: 'main_moved' });
    // With no main photo, any photo may lead.
    const noMain = SLOTS.map((s) => ({ ...s, is_main: false }));
    expect(planOrder(noMain, ['p2', 'p1', 'p3', 'c1', 'c2']).outcome).toBe('ok');
  });

  test('planOrder refuses a list that is not exactly the slots', () => {
    for (const order of [
      ['p1', 'p2', 'p3', 'c1'],
      ['p1', 'p2', 'p3', 'c1', 'c2', 'x'],
      ['p1', 'p2', 'p3', 'c1', 'x'],
      ['p1', 'p1', 'p3', 'c1', 'c2'],
    ]) {
      expect(planOrder(SLOTS, order)).toEqual({ outcome: 'not_the_slots' });
    }
  });

  test('planMain swaps the new main into slot 1 and the old slot-1 photo into its place', () => {
    expect(planMain(SLOTS, 'p3')).toEqual(['p3', 'p2', 'p1']);
    expect(planMain(SLOTS, 'p1')).toEqual(['p1', 'p2', 'p3']);
    expect(planMain(SLOTS, 'nope')).toEqual(['p1', 'p2', 'p3']);
  });
});

describe('the media routes before the service is wired', () => {
  const ports: MemberAuthPorts = {
    tokens: {
      verify: (token) =>
        Promise.resolve(
          token === 'good'
            ? { memberId: crypto.randomUUID(), sessionId: 's', clientKind: 'app' }
            : null,
        ),
    },
    denyList: { isDenied: () => Promise.resolve(false) },
    recentAuth: { isRecent: () => Promise.resolve(false) },
    accountStatus: { statusOf: () => Promise.resolve('active') },
  };

  const app = async () => {
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'media.upload',
          scope: 'account',
          maxRequests: 30,
          windowSeconds: 3600,
          lockoutSeconds: null,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const root = createRouter();
    root.use('*', requestContext(createLogger('error')));
    root.onError(errorHandler);
    root.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountMediaRoutes(v1, {
      guards: createMemberGuards(ports),
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
    });
    root.route('/', v1);
    return root;
  };
  const id = '0190a000-0000-7000-8000-000000000387';

  test('every route asks for sign-in first, then answers 503', async () => {
    const routes: [string, string, unknown?][] = [
      [
        'POST',
        '/v1/media/upload-url',
        { kind: 'photo', mime_type: 'image/jpeg', bytes: 1, sha256: 'a'.repeat(64) },
      ],
      ['POST', `/v1/media/${id}/complete`],
      ['POST', `/v1/media/${id}/review-request`],
      ['PATCH', '/v1/me/media/order', { order: [id] }],
      ['PUT', '/v1/me/media/main', { media_id: id }],
      ['DELETE', `/v1/me/media/${id}`],
      ['POST', `/v1/me/media/${id}/restore`],
    ];
    const root = await app();
    for (const [method, path, body] of routes) {
      const init = (token?: string) => ({
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect({ path, status: (await root.request(path, init())).status }).toEqual({
        path,
        status: 401,
      });
      const res = await root.request(path, init('good'));
      expect({ path, status: res.status }).toEqual({ path, status: 503 });
    }
  });

  test('P-1055: complete is capped per member (media.complete) before anything is read', async () => {
    const member = crypto.randomUUID();
    const fixed: MemberAuthPorts = {
      ...ports,
      tokens: {
        verify: (token) =>
          Promise.resolve(
            token === 'good' ? { memberId: member, sessionId: 's', clientKind: 'app' } : null,
          ),
      },
    };
    const policies = createPolicyStore(
      staticPolicySource([
        {
          key: 'media.complete',
          scope: 'account',
          maxRequests: 2,
          windowSeconds: 3600,
          lockoutSeconds: null,
          algorithm: 'sliding_window',
          isActive: true,
        },
      ]),
    );
    await policies.reload();
    const root = createRouter();
    root.use('*', requestContext(createLogger('error')));
    root.onError(errorHandler);
    root.notFound(notFoundHandler);
    const v1 = createRouter().basePath('/v1') as Router;
    mountMediaRoutes(v1, {
      guards: createMemberGuards(fixed),
      rateLimits: { policies, limiter: createMemoryRateLimiter() },
    });
    root.route('/', v1);
    const complete = () =>
      root.request(`/v1/media/${id}/complete`, {
        method: 'POST',
        headers: { Authorization: 'Bearer good' },
      });
    // Unwired, each allowed call answers 503; the third is refused by the cap first.
    expect([
      (await complete()).status,
      (await complete()).status,
      (await complete()).status,
    ]).toEqual([503, 503, 429]);
  });

  test('the default hand-off sends nothing: the processing row is the job', async () => {
    expect(
      await pendingRowMediaQueue.enqueue({
        name: MEDIA_PROCESS_JOB,
        data: { media_id: id },
        singletonKey: id,
      }),
    ).toBeUndefined();
    expect(MediaProcessJobSchema.safeParse({ media_id: id, extra: 1 }).success).toBe(false);
  });
});

describe('matchesSignature (evidence on complete, GAP-MOD04-43)', () => {
  const bytes = (...parts: (string | number[])[]) =>
    Uint8Array.from(
      parts.flatMap((part) =>
        typeof part === 'string' ? Array.from(part, (c) => c.charCodeAt(0)) : part,
      ),
    );
  const jpeg = bytes([0xff, 0xd8, 0xff, 0xe1]);
  const png = bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 ');
  const heic = (brand: string) => bytes([0, 0, 0, 0x18], 'ftyp', brand);
  const pdf = bytes('%PDF-1.4');

  test('each type matches its own signature, whatever the case or spaces of the type', () => {
    expect([
      matchesSignature('image/jpeg', jpeg),
      matchesSignature(' Image/JPEG ', jpeg),
      matchesSignature('image/png', png),
      matchesSignature('image/webp', webp),
      ...['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1'].map((brand) =>
        matchesSignature('image/heic', heic(brand)),
      ),
      matchesSignature('image/heif', heic('mif1')),
      matchesSignature('application/pdf', pdf),
    ]).toEqual(Array(14).fill(true));
  });

  test('P-1055: an ISO base media file passes only with a brand of its declared type', () => {
    const box = (brand: string) => bytes([0, 0, 0, 0x18], `ftyp${brand}`);
    // HEIC and M4A files are ISO base media too: they are not clips.
    expect(matchesSignature('video/mp4', box('heic'))).toBe(false);
    expect(matchesSignature('video/mp4', box('M4A '))).toBe(false);
    expect(matchesSignature('video/quicktime', box('isom'))).toBe(false);
    expect(matchesSignature('video/quicktime', box('heic'))).toBe(false);
    expect(matchesSignature('audio/mp4', box('heic'))).toBe(false);
    expect(matchesSignature('audio/mp4', box('qt  '))).toBe(false);
    expect(matchesSignature('video/mp4', box('xxxx'))).toBe(false);
    // The brands phones write.
    expect(
      ['isom', 'mp42', 'mp41', 'avc1', 'iso5', 'M4V '].every((b) =>
        matchesSignature('video/mp4', box(b)),
      ),
    ).toBe(true);
    expect(matchesSignature('video/quicktime', box('qt  '))).toBe(true);
    expect(['M4A ', 'isom', 'mp42'].every((b) => matchesSignature('audio/mp4', box(b)))).toBe(true);
  });

  test('P-0518: the clip and voice types match their own signatures and not each other', () => {
    const mp4 = bytes([0, 0, 0, 0x18], 'ftypisom');
    const mov = bytes([0, 0, 0, 0x14], 'ftypqt  ');
    const ogg = bytes('OggS', [0, 2]);
    const adts = bytes([0xff, 0xf1, 0x50, 0x80]);
    const adif = bytes('ADIF');
    expect([
      matchesSignature('video/mp4', mp4),
      matchesSignature('video/quicktime', mov),
      matchesSignature('audio/mp4', mp4),
      matchesSignature('audio/ogg', ogg),
      matchesSignature('audio/opus', ogg),
      matchesSignature('audio/aac', adts),
      matchesSignature('audio/aac', bytes([0xff, 0xf9])),
      matchesSignature('audio/aac', adif),
    ]).toEqual(Array(8).fill(true));
    expect([
      matchesSignature('video/mp4', ogg),
      matchesSignature('audio/ogg', mp4),
      matchesSignature('audio/aac', bytes([0xff, 0xe1])),
      matchesSignature('audio/aac', bytes([0xff, 0xf3])),
      matchesSignature('audio/aac', bytes([0xff])),
      matchesSignature('video/quicktime', bytes([0, 0, 0, 0x14], 'moov')),
      // Each declared type refuses another type's bytes.
      matchesSignature('audio/mp4', ogg),
      matchesSignature('audio/opus', mp4),
      matchesSignature('video/quicktime', ogg),
      // An inherited name is no signature (own keys only).
      matchesSignature('constructor', mp4),
      matchesSignature('__proto__', mp4),
    ]).toEqual(Array(11).fill(false));
  });

  test('a renamed, truncated or unknown file does not match', () => {
    expect([
      matchesSignature('image/jpeg', pdf),
      matchesSignature('application/pdf', jpeg),
      matchesSignature('image/png', png.slice(0, 7)),
      matchesSignature('image/jpeg', bytes([0xff, 0xd8])),
      matchesSignature('image/webp', bytes('RIFF', [1, 2, 3, 4], 'AVI ')),
      matchesSignature('image/heic', heic('avif')),
      matchesSignature('image/heic', bytes([0, 0, 0, 0x18], 'moov', 'heic')),
      matchesSignature('application/pdf', bytes('%PDF')),
      matchesSignature('application/pdf', bytes(' %PDF-1.4')),
      matchesSignature('text/plain', bytes('hello')),
      matchesSignature('image/jpeg', new Uint8Array()),
    ]).toEqual(Array(11).fill(false));
  });
});

describe('pdfEvidenceRefused (GAP-MOD04-43)', () => {
  test('production refuses PDF evidence while the sanitiser is missing; nothing else is refused', () => {
    expect({
      ready: PDF_SANITISER_READY,
      production: pdfEvidenceRefused('production', 'evidence', ' Application/PDF '),
      staging: pdfEvidenceRefused('staging', 'evidence', 'application/pdf'),
      local: pdfEvidenceRefused('local', 'evidence', 'application/pdf'),
      unset: pdfEvidenceRefused(undefined, 'evidence', 'application/pdf'),
      jpeg: pdfEvidenceRefused('production', 'evidence', 'image/jpeg'),
      photo: pdfEvidenceRefused('production', 'photo', 'application/pdf'),
      closed: pdfEvidenceRefused('production', 'evidence', 'application/pdf', true),
    }).toEqual({
      ready: false,
      production: true,
      staging: false,
      local: false,
      unset: false,
      jpeg: false,
      photo: false,
      closed: false,
    });
  });
});

describe('hasSignature (P-0518)', () => {
  test('every type the seeds allow has one; another type does not', () => {
    const seeded = [
      'image/jpeg',
      'image/png',
      'image/heic',
      'image/heif',
      'video/mp4',
      'video/quicktime',
      'audio/ogg',
      'audio/opus',
      'audio/mp4',
      'audio/aac',
      'application/pdf',
    ];
    expect(seeded.every(hasSignature)).toBe(true);
    expect([
      hasSignature(' Image/JPEG '),
      hasSignature('audio/mpeg'),
      // Inherited names are no signatures (own keys only).
      hasSignature('constructor'),
      hasSignature('__proto__'),
    ]).toEqual([true, false, false, false]);
  });
});
