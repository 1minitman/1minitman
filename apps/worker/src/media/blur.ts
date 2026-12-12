import type { Rendition } from './ports';

// The blurred rendition of a photo (MOD-04-WRK-followup-blur-variant, P-0445, TRX-248; closes
// GAP-MOD07-31). The likes list shows it to members who may not see the sharp photo, so it must not
// let the person be recognised. The transcoder makes it (the provider rule on `Transcoder`); this
// check, without an image library, refuses anything that is not a JPEG at most 32 px on its long
// side, so a provider that ignores the rule cannot pass a sharp image through `blurred.jpg`.

/** The longest side a blurred rendition may have, in pixels. */
export const BLURRED_MAX_PX = 32;
/** The `variants` entry and file name of the blurred rendition. */
export const BLURRED_RENDITION = 'blurred';
export const BLURRED_FILE = 'blurred.jpg';

/** Start-of-frame markers: every SOFn except DHT (C4), JPG (C8) and DAC (CC). */
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Width and height from a JPEG's frame header; null when the bytes are not a readable JPEG. */
export const jpegSize = (bytes: Uint8Array): { width: number; height: number } | null => {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    // Start of Scan before any frame header: not a usable JPEG.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
    if (length < 2 || at + 2 + length > bytes.length) return null;
    if (SOF.has(marker)) {
      if (length < 7) return null;
      const height = (bytes[at + 5]! << 8) | bytes[at + 6]!;
      const width = (bytes[at + 7]! << 8) | bytes[at + 8]!;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    at += 2 + length;
  }
  return null;
};

/** Why a blurred rendition is refused, or null when it may be stored. */
export const blurredProblem = (rendition: Rendition | null | undefined): string | null => {
  if (!rendition) return 'the transcoder made no blurred rendition for a photo';
  if (rendition.mime !== 'image/jpeg') return 'the blurred rendition is not a JPEG';
  const size = jpegSize(rendition.bytes);
  if (!size) return 'the blurred rendition is not a readable JPEG';
  if (Math.max(size.width, size.height) > BLURRED_MAX_PX) {
    return `the blurred rendition is ${size.width}x${size.height}, over ${BLURRED_MAX_PX} px`;
  }
  return null;
};

/** PLACEHOLDER (GAP-MOD04-15): an 8x8 mid-grey JPEG, no likeness at all; non-production only. */
export const PLACEHOLDER_BLURRED_JPEG = Uint8Array.from(
  Buffer.from(
    '/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwAooooA/9k=',
    'base64',
  ),
);
