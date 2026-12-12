import { describe, expect, test } from 'bun:test';
import {
  BLURRED_FILE,
  BLURRED_MAX_PX,
  blurredProblem,
  jpegSize,
  PLACEHOLDER_BLURRED_JPEG,
} from './blur';
import { JPEG_64X48 } from './blur-fixtures.test-support';
import { placeholderProviders } from './placeholders';

// The blurred rendition's check (P-0445, TRX-248): a JPEG at most 32 px on its long side.

const jpeg = (bytes: Uint8Array) => ({ name: BLURRED_FILE, mime: 'image/jpeg', bytes });

describe('the blurred rendition', () => {
  test('jpegSize reads the frame header; anything else is null', () => {
    expect(jpegSize(PLACEHOLDER_BLURRED_JPEG)).toEqual({ width: 8, height: 8 });
    expect(jpegSize(JPEG_64X48)).toEqual({ width: 64, height: 48 });
    expect(jpegSize(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull();
    // Cut inside the frame header (APP0 ends at byte 20; the frame header runs to byte 39).
    expect(jpegSize(JPEG_64X48.slice(0, 30))).toBeNull();
    // A frame header too short to hold a size.
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x05, 8, 0, 8]))).toBeNull();
    // A scan before any frame header, and a zero-sized frame.
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull();
    expect(
      jpegSize(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x08, 8, 0, 0, 0, 0, 1])),
    ).toBeNull();
    expect(jpegSize(new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0x00]))).toBeNull();
  });

  /** A frame header (`marker`, one component) for a `width` x `height` image. */
  const frame = (marker: number, width: number, height: number) => [
    0xff,
    marker,
    0x00,
    0x0b,
    8,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    1,
    1,
    0x11,
    0,
  ];
  const file = (...segments: number[][]) => new Uint8Array([0xff, 0xd8, ...segments.flat()]);

  test('the reviewer’s six: no SOI, a short frame header, a scan first, DHT, progressive, tall', () => {
    // (1) No start-of-image marker, in either byte.
    expect(jpegSize(new Uint8Array([0x00, 0xd8, ...frame(0xc0, 8, 8)]))).toBeNull();
    expect(jpegSize(new Uint8Array([0xff, 0x00, ...frame(0xc0, 8, 8)]))).toBeNull();
    // (2) A frame header of length 2 to 6 holds no size, even with bytes after it.
    for (const length of [2, 3, 6]) {
      const short = [0xff, 0xc0, 0x00, length, ...new Array(length - 2).fill(8)];
      expect(jpegSize(file(short, frame(0xc0, 8, 8)))).toBeNull();
    }
    // (3) A scan before any frame header stops the read, even with a frame after it.
    expect(jpegSize(file([0xff, 0xda, 0x00, 0x02], frame(0xc0, 8, 8)))).toBeNull();
    // (4) A Huffman table (DHT, C4) is not a frame: its bytes are skipped, the real frame read.
    expect(
      jpegSize(file([0xff, 0xc4, 0x00, 0x08, 8, 0, 0x40, 0, 0x40, 1], frame(0xc0, 8, 8))),
    ).toEqual({
      width: 8,
      height: 8,
    });
    // (5) A progressive frame (SOF2) gives its size.
    expect(jpegSize(file(frame(0xc2, 24, 16)))).toEqual({ width: 24, height: 16 });
  });

  test('(6) the long side decides: a tall 20x40 image is refused, a wide 40x20 too', () => {
    expect(blurredProblem(jpeg(file(frame(0xc0, 20, 40))))).toBe(
      'the blurred rendition is 20x40, over 32 px',
    );
    expect(blurredProblem(jpeg(file(frame(0xc0, 40, 20))))).toBe(
      'the blurred rendition is 40x20, over 32 px',
    );
    expect(blurredProblem(jpeg(file(frame(0xc0, 32, 32))))).toBeNull();
  });

  test('a 64 px JPEG, a PNG, an unreadable file or none at all is refused; 8 px passes', () => {
    expect(BLURRED_MAX_PX).toBe(32);
    expect(blurredProblem(jpeg(PLACEHOLDER_BLURRED_JPEG))).toBeNull();
    expect(blurredProblem(jpeg(JPEG_64X48))).toBe('the blurred rendition is 64x48, over 32 px');
    expect(blurredProblem({ ...jpeg(PLACEHOLDER_BLURRED_JPEG), mime: 'image/png' })).toBe(
      'the blurred rendition is not a JPEG',
    );
    expect(blurredProblem(jpeg(new Uint8Array([1, 2, 3, 4])))).toBe(
      'the blurred rendition is not a readable JPEG',
    );
    expect(blurredProblem(null)).toBe('the transcoder made no blurred rendition for a photo');
  });

  test('the placeholder gives a photo the fixed grey square and a clip none', async () => {
    const { transcoder } = placeholderProviders('local');
    const photo = await transcoder.process({
      kind: 'photo',
      mime: 'image/jpeg',
      bytes: JPEG_64X48,
    });
    expect(photo.blurred).toEqual(jpeg(PLACEHOLDER_BLURRED_JPEG));
    const clip = await transcoder.process({
      kind: 'clip',
      mime: 'video/mp4',
      bytes: new Uint8Array([1]),
    });
    expect(clip.blurred).toBeNull();
  });
});
