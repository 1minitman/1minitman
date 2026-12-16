// The type check of a website upload (MOD-14-WRK-01, P-0567; TRX-352; plan rule 20, [WEB §3.12]):
// the file's first bytes must be those of the media type it was declared as. A linear check of
// fixed offsets, no pattern search; it runs in every environment, before the scanner port.

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));

/** Whether `bytes` holds `signature` at `offset`. */
const hasAt = (bytes: Uint8Array, signature: readonly number[], offset = 0): boolean => {
  if (bytes.length < offset + signature.length) return false;
  for (let i = 0; i < signature.length; i += 1) {
    if (bytes[offset + i] !== signature[i]) return false;
  }
  return true;
};

const JPEG = [0xff, 0xd8, 0xff];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const RIFF = ascii('RIFF');
const WEBP = ascii('WEBP');
const FTYP = ascii('ftyp');
/** HEIC major brands: still image, extended range, and the two HEIF image/sequence brands. */
const HEIC_BRANDS = ['heic', 'heix', 'mif1', 'msf1'].map(ascii);
const PDF = ascii('%PDF-');
/** A DOCX is a ZIP package: a local file header first. */
const ZIP = [0x50, 0x4b, 0x03, 0x04];

const CHECKS: Record<string, (bytes: Uint8Array) => boolean> = {
  'image/jpeg': (b) => hasAt(b, JPEG),
  'image/png': (b) => hasAt(b, PNG),
  'image/webp': (b) => hasAt(b, RIFF) && hasAt(b, WEBP, 8),
  'image/heic': (b) => hasAt(b, FTYP, 4) && HEIC_BRANDS.some((brand) => hasAt(b, brand, 8)),
  'application/pdf': (b) => hasAt(b, PDF),
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': (b) => hasAt(b, ZIP),
};

/** True when the bytes start as the declared type's files do; false for any other type. */
export const matchesDeclaredType = (bytes: Uint8Array, mimeType: string): boolean => {
  const check = CHECKS[mimeType];
  return check ? check(bytes) : false;
};
