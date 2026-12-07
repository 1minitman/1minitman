import { getRandomBytes } from 'expo-crypto';

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * A UUID version 7 made on the device: 48 bits of time, then random bits from the system's
 * secure source. The server's ids are version 7 too (Technical Reference 10.1), so an id made
 * offline sorts by time like any other and cannot collide with another device's.
 */
export const uuidv7 = (
  now: number = Date.now(),
  random: (count: number) => Uint8Array = getRandomBytes,
): string => {
  const bytes = new Uint8Array(16);
  bytes.set(random(10), 6);
  let time = now;
  for (let at = 5; at >= 0; at -= 1) {
    bytes[at] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70; // version 7
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80; // RFC 9562 variant
  const text = hex(bytes);
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`;
};
