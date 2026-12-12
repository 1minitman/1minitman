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
