import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPrepare, pickMedia, pickerOptions, type ReEncode } from './media-picker';
import {
  jpegMetadataFree,
  stripJpegMetadata,
  uploadMedia,
  type UploadLimits,
  type UploadPorts,
} from './media-upload';

jest.mock('expo-image-manipulator', () => ({
  ImageManipulator: { manipulate: jest.fn() },
  SaveFormat: { JPEG: 'jpeg' },
}));
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' },
}));

// P-0668: the library picker, the photo re-encode, and the rule that no photo leaves the phone
// with its metadata. The JPEGs here are built byte by byte; the location in them is made up.

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
const be16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

/** An EXIF block (big-endian TIFF) whose IFD0 points at a GPS IFD with a latitude. */
const exifWithGps = () => {
  const tiff = [
    ...ascii('MM'),
    ...be16(42),
    ...be32(8),
    // IFD0: one entry, GPSInfo (0x8825) → the GPS IFD at offset 26.
    ...be16(1),
    ...be16(0x8825),
    ...be16(4),
    ...be32(1),
    ...be32(26),
    ...be32(0),
    // GPS IFD: GPSLatitudeRef "N" and GPSLatitude 6/1 31/1 28/1 (made up).
    ...be16(2),
    ...be16(0x0001),
    ...be16(2),
    ...be32(2),
    ...ascii('N'),
    0,
    0,
    0,
    ...be16(0x0002),
    ...be16(5),
    ...be32(3),
    ...be32(56),
    ...be32(0),
    ...be32(6),
    ...be32(1),
    ...be32(31),
    ...be32(1),
    ...be32(28),
    ...be32(1),
  ];
  const body = [...ascii('Exif'), 0, 0, ...tiff];
  return [0xff, 0xe1, ...be16(body.length + 2), ...body];
};
/** A quantisation table, Start of Scan and some image data, as any JPEG has. */
const imageData = [
  0xff,
  0xdb,
  ...be16(67),
  0,
  ...new Array<number>(64).fill(1),
  0xff,
  0xda,
  ...be16(8),
  1,
  1,
  0,
  0,
  63,
  0,
  0x12,
  0x34,
  0x56,
  0xff,
  0xd9,
];
const GPS_TAGGED = new Uint8Array([0xff, 0xd8, ...exifWithGps(), ...imageData]);
const CLEAN = new Uint8Array([0xff, 0xd8, ...imageData]);
/** GPSInfo's tag (0x8825) and the EXIF header, as they appear in the bytes. */
const containsSequence = (bytes: Uint8Array, sequence: number[]) =>
  bytes.some((_, i) => sequence.every((b, j) => bytes[i + j] === b));
const carriesLocation = (bytes: Uint8Array) =>
  containsSequence(bytes, [0x88, 0x25]) || containsSequence(bytes, ascii('Exif'));

const LIMITS: UploadLimits = {
  mimeTypes: { photo: ['image/jpeg'], clip: ['video/mp4', 'video/quicktime'] },
  maxBytes: { photo: 15_728_640, clip: 52_428_800 },
};
const PICKED = { uri: 'file:///picked.jpg', kind: 'photo' as const, mimeType: 'image/jpeg' };

/** The upload ports around `prepare`; the files on "disk" are the two JPEGs above. */
const portsWith = (reEncode: ReEncode) => {
  const files: Record<string, Uint8Array> = {
    'file:///picked.jpg': GPS_TAGGED,
    'file:///re-encoded.jpg': CLEAN,
  };
  const sent: Uint8Array[] = [];
  const ports: UploadPorts = {
    prepare: createPrepare(reEncode),
    readBytes: jest.fn(async (uri: string) => files[uri]!.slice().buffer),
    sha256: jest.fn(async () => new Uint8Array(32).buffer),
    requestUpload: jest.fn(async () => ({
      media_id: '0190f0f0-0000-7000-8000-000000000001',
      url: 'https://store.example.test/put',
      headers: {},
      expires_at: '2999-01-01T00:00:00.000Z',
    })) as unknown as UploadPorts['requestUpload'],
    put: jest.fn(async (_upload, bytes: ArrayBuffer) => {
      sent.push(new Uint8Array(bytes));
    }),
    complete: jest.fn(async () => ({}) as never),
    online: () => true,
    waitOnline: async () => {},
    sleep: async () => {},
    now: () => 0,
  };
  return { ports, sent };
};

describe('photo metadata never leaves the phone (P-0668)', () => {
  test('the fixtures: one carries EXIF with a GPS block, the other nothing', () => {
    expect(carriesLocation(GPS_TAGGED)).toBe(true);
    expect(jpegMetadataFree(GPS_TAGGED)).toBe(false);
    expect(carriesLocation(CLEAN)).toBe(false);
    expect(jpegMetadataFree(CLEAN)).toBe(true);
  });

  test('a GPS-tagged photo is re-encoded, and what is sent has no location', async () => {
    const reEncode = jest.fn<ReturnType<ReEncode>, Parameters<ReEncode>>(async () => ({
      uri: 'file:///re-encoded.jpg',
    }));
    const { ports, sent } = portsWith(reEncode);
    expect((await uploadMedia(PICKED, LIMITS, ports)).phase).toBe('done');
    expect(reEncode).toHaveBeenCalledWith('file:///picked.jpg', null, 0.85);
    expect(ports.readBytes).not.toHaveBeenCalledWith('file:///picked.jpg');
    expect(sent).toHaveLength(1);
    expect(carriesLocation(sent[0]!)).toBe(false);
  });

  test('a re-encode that kept the metadata: it is cut out; the image data is sent as it is', async () => {
    const { ports, sent } = portsWith(async (uri) => ({ uri }));
    expect((await uploadMedia(PICKED, LIMITS, ports)).phase).toBe('done');
    expect(sent).toHaveLength(1);
    expect(carriesLocation(sent[0]!)).toBe(false);
    expect(Array.from(sent[0]!)).toEqual(Array.from(CLEAN));
  });

  test("the platform encoder's own EXIF block (colour space, size) is cut out too", () => {
    // What iOS wrote in the simulator smoke: JFIF, then an EXIF block with no location.
    const encoderExif = [
      0xff,
      0xe1,
      ...be16(2 + 6 + 8),
      ...ascii('Exif'),
      0,
      0,
      ...ascii('MM'),
      0,
      42,
      0,
      0,
      0,
      8,
    ];
    const jfif = [0xff, 0xe0, ...be16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
    const written = new Uint8Array([0xff, 0xd8, ...jfif, ...encoderExif, ...imageData]);
    expect(jpegMetadataFree(written)).toBe(false);
    const stripped = stripJpegMetadata(written)!;
    expect(jpegMetadataFree(stripped)).toBe(true);
    expect(Array.from(stripped)).toEqual([0xff, 0xd8, ...jfif, ...imageData]);
  });

  test('nothing after the end of the image is kept, and comments are cut too', () => {
    // A gain map or a second image after EOI carries its own EXIF; a COM segment is free text.
    const trailer = [0xff, 0xd8, ...exifWithGps(), ...imageData];
    const comment = [0xff, 0xfe, ...be16(2 + 5), ...ascii('hello')];
    const written = new Uint8Array([0xff, 0xd8, ...comment, ...imageData, ...trailer]);
    const stripped = stripJpegMetadata(written)!;
    expect(Array.from(stripped)).toEqual(Array.from(CLEAN));
    expect(carriesLocation(stripped)).toBe(false);
    expect(containsSequence(stripped, ascii('hello'))).toBe(false);
    // Image data with no end is not a whole image.
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 8, 1, 2]))).toBeNull();
  });

  test('cutting APP1 cannot leave a photo sideways: the re-encode bakes the rotation in', () => {
    // What the image manipulator wrote on an iOS 27 simulator (20 Dec 2026) for a 1200 x 900
    // picture stored with EXIF Orientation 6: the frame is already 900 x 1200 (portrait).
    const reEncoded = new Uint8Array(
      readFileSync(join(__dirname, '__fixtures__', 'ios-reencode-of-orientation-6.jpg')),
    );
    const frameOf = (bytes: Uint8Array) => {
      const at = bytes.findIndex((b, i) => b === 0xff && bytes[i + 1] === 0xc0);
      return {
        height: (bytes[at + 5]! << 8) | bytes[at + 6]!,
        width: (bytes[at + 7]! << 8) | bytes[at + 8]!,
      };
    };
    expect(frameOf(reEncoded)).toEqual({ width: 900, height: 1200 });
    // Its own EXIF says Orientation 1 (as stored): the turn is in the pixels, not in a tag.
    const app1 = reEncoded.findIndex((b, i) => b === 0xff && reEncoded[i + 1] === 0xe1);
    const tiff = app1 + 10; // FF E1, length, "Exif\0\0"
    const little = reEncoded[tiff] === 0x49;
    const u16 = (at: number) =>
      little
        ? reEncoded[at]! | (reEncoded[at + 1]! << 8)
        : (reEncoded[at]! << 8) | reEncoded[at + 1]!;
    const u32 = (at: number) =>
      little ? u16(at) | (u16(at + 2) << 16) : (u16(at) << 16) | u16(at + 2);
    const ifd0 = tiff + u32(tiff + 4);
    const orientation = Array.from({ length: u16(ifd0) }, (_, i) => ifd0 + 2 + i * 12)
      .filter((entry) => u16(entry) === 0x0112)
      .map((entry) => u16(entry + 8));
    expect(orientation.every((value) => value === 1)).toBe(true);
    const sent = stripJpegMetadata(reEncoded)!;
    expect(jpegMetadataFree(sent)).toBe(true);
    expect(frameOf(sent)).toEqual({ width: 900, height: 1200 });
    expect(containsSequence(sent, ascii('Exif'))).toBe(false);
  });

  test('a photo that is not a well-formed JPEG after preparing is refused', async () => {
    const { ports, sent } = portsWith(async () => ({ uri: 'file:///not-a-jpeg' }));
    (ports.readBytes as jest.Mock).mockResolvedValueOnce(
      new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer,
    );
    expect(await uploadMedia(PICKED, LIMITS, ports)).toEqual({
      phase: 'refused',
      refusal: { reason: 'unreadable' },
    });
    expect(ports.requestUpload).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 4, 1, 1]))).toBeNull();
    expect(stripJpegMetadata(new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 40, 1, 1]))).toBeNull();
  });

  test('the guard: what is free of metadata and what is not', () => {
    expect(jpegMetadataFree(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(jpegMetadataFree(new Uint8Array([0xff, 0xd8]))).toBe(false);
    // A header that ends before its image data (no Start of Scan) is not a clean JPEG.
    expect(jpegMetadataFree(new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 4, 1, 1]))).toBe(false);
    expect(jpegMetadataFree(new Uint8Array([0xff, 0xd8, 0xff, 0xdb]))).toBe(false);
    // XMP and IPTC count as metadata, as EXIF does.
    expect(jpegMetadataFree(new Uint8Array([0xff, 0xd8, 0xff, 0xed, 0, 2, 0xff, 0xda]))).toBe(
      false,
    );
  });
});

describe('prepare (P-0668)', () => {
  test('a chat image is re-encoded like a photo; a chat voice note goes as recorded (P-0817)', async () => {
    const reEncode = jest.fn<ReturnType<ReEncode>, Parameters<ReEncode>>(async () => ({
      uri: 'file:///out.jpg',
    }));
    const prepare = createPrepare(reEncode);
    expect(
      await prepare({ uri: 'file:///c.heic', kind: 'chat_image', mimeType: 'image/heic' }, null),
    ).toEqual({ uri: 'file:///out.jpg', kind: 'chat_image', mimeType: 'image/jpeg', bytes: 0 });
    expect(reEncode).toHaveBeenCalledTimes(1);
    expect(
      await prepare(
        { uri: 'file:///n.m4a', kind: 'chat_voice', mimeType: 'audio/mp4', durationMs: 4000 },
        null,
      ),
    ).toEqual({
      uri: 'file:///n.m4a',
      kind: 'chat_voice',
      mimeType: 'audio/mp4',
      bytes: 0,
      durationMs: 4000,
    });
    expect(reEncode).toHaveBeenCalledTimes(1);
  });

  test('every photo is re-encoded as JPEG, resized only past 2048 px', async () => {
    const reEncode = jest.fn<ReturnType<ReEncode>, Parameters<ReEncode>>(async () => ({
      uri: 'file:///out.jpg',
    }));
    const prepare = createPrepare(reEncode);
    expect(await prepare({ ...PICKED, width: 800, height: 600 }, null)).toEqual({
      uri: 'file:///out.jpg',
      kind: 'photo',
      mimeType: 'image/jpeg',
      bytes: 0,
    });
    expect(reEncode).toHaveBeenLastCalledWith('file:///picked.jpg', null, 0.85);
    await prepare({ ...PICKED, mimeType: 'image/heic', width: 3024, height: 4032 }, null);
    expect(reEncode).toHaveBeenLastCalledWith('file:///picked.jpg', { height: 2048 }, 0.85);
  });

  test('a report screenshot is re-encoded like a photo and keeps its kind (P-0749)', async () => {
    const reEncode = jest.fn<ReturnType<ReEncode>, Parameters<ReEncode>>(async () => ({
      uri: 'file:///out.jpg',
    }));
    expect(
      await createPrepare(reEncode)(
        {
          uri: 'file:///s.png',
          kind: 'evidence',
          mimeType: 'image/png',
          width: 1290,
          height: 2796,
        },
        null,
      ),
    ).toEqual({ uri: 'file:///out.jpg', kind: 'evidence', mimeType: 'image/jpeg', bytes: 0 });
    expect(reEncode).toHaveBeenCalledWith('file:///s.png', { height: 2048 }, 0.85);
  });

  test('a clip goes as picked, with its duration', async () => {
    const reEncode = jest.fn();
    const clip = {
      uri: 'file:///c.mov',
      kind: 'clip' as const,
      mimeType: 'video/quicktime',
      durationMs: 12_000,
    };
    expect(await createPrepare(reEncode)(clip, null)).toEqual({
      uri: 'file:///c.mov',
      kind: 'clip',
      mimeType: 'video/quicktime',
      bytes: 0,
      durationMs: 12_000,
    });
    expect(reEncode).not.toHaveBeenCalled();
  });
});

describe('pickMedia (P-0668)', () => {
  test('asks the library for one file of the kind, no EXIF, no editing', () => {
    expect(pickerOptions('photo')).toMatchObject({
      mediaTypes: ['images'],
      allowsMultipleSelection: false,
      allowsEditing: false,
      exif: false,
    });
    expect(pickerOptions('clip').mediaTypes).toEqual(['videos']);
    // A report screenshot is an image (P-0749).
    expect(pickerOptions('evidence').mediaTypes).toEqual(['images']);
  });

  test('a cancel is not an error: nothing is picked', async () => {
    expect(await pickMedia('photo', async () => ({ canceled: true, assets: null }))).toBeNull();
  });

  test('describes the picked file, with a clip duration in ms and a type from its name', async () => {
    const launch = jest.fn(async () => ({
      canceled: false as const,
      assets: [{ uri: 'file:///v.MOV', width: 1080, height: 1920, duration: 12_345.6 }],
    }));
    expect(await pickMedia('clip', launch as never)).toEqual({
      uri: 'file:///v.MOV',
      kind: 'clip',
      mimeType: 'video/quicktime',
      width: 1080,
      height: 1920,
      durationMs: 12_346,
    });
    const photo = jest.fn(async () => ({
      canceled: false as const,
      assets: [{ uri: 'file:///p.heic', width: 0, height: 0, mimeType: 'image/heic' }],
    }));
    expect(await pickMedia('photo', photo as never)).toEqual({
      uri: 'file:///p.heic',
      kind: 'photo',
      mimeType: 'image/heic',
      width: undefined,
      height: undefined,
      durationMs: undefined,
    });
  });
});
