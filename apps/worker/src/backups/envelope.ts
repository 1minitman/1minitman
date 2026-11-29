import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type { DataKeys, KeyMode } from './data-keys';

/**
 * Client-side encryption of a database dump before upload (TRX-011): AES-256-GCM under a fresh
 * data key per dump, the data key wrapped (by KMS in production, by an X25519 key pair before
 * production: 1MM-ADR-0082) and stored in the file header. The body is encrypted in chunks so a
 * dump of any size streams through a fixed buffer, in the STREAM construction (Hoang,
 * Reyhanitabar, Rogaway, Vizár 2015; as Tink's streaming AEAD): each chunk has its own nonce
 * `prefix ‖ counter ‖ last`, and the header is authenticated with every chunk. Reordered,
 * repeated, altered or truncated chunks fail to decrypt, and so does a stream cut at a chunk
 * boundary, because only the final chunk carries the `last` flag.
 *
 * File layout (**Recommendation**, GAP-MOD00-40 and 1MM-ADR-0082: no source fixes a format):
 *
 *     "1MMDUMP2"            8 bytes, magic and format version
 *     key mode              1 byte: 1 = kms, 2 = keypair
 *     wrapped key length    uint16, big-endian
 *     wrapped key           the KMS CiphertextBlob, or the key-pair wrapped form
 *     nonce prefix          7 random bytes
 *     chunk size            uint32, big-endian (plaintext bytes per chunk)
 *     chunks                ciphertext ‖ 16-byte tag; every chunk is full but the last
 *
 * Version 1 (`1MMDUMP1`, written by the first build of MOD-00-WRK-02) has no mode byte and is
 * read as `kms`. Only version 2 is written.
 */

export const ENVELOPE_MAGIC = new TextEncoder().encode('1MMDUMP2');
export const ENVELOPE_MAGIC_V1 = new TextEncoder().encode('1MMDUMP1');
/** Bytes a reader needs to know the key mode of a file (`envelopeModeOf`). */
export const ENVELOPE_MODE_BYTES = ENVELOPE_MAGIC.byteLength + 1;
export const DEFAULT_CHUNK_BYTES = 64 * 1024;
/**
 * The largest chunk either side accepts. The chunk size is read from the header before anything
 * is authenticated, so without a bound an altered header could make a restore buffer the whole
 * file (up to 4 GiB per chunk) before the first tag check fails.
 */
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const PREFIX_BYTES = 7;
const TAG_BYTES = 16;
const MAX_CHUNKS = 2 ** 32;
const MODE_CODES: Record<KeyMode, number> = { kms: 1, keypair: 2 };

/** A wrapped data key and the mode that wrapped it. */
export interface WrappedKey {
  mode: KeyMode;
  bytes: Uint8Array;
}

export class EnvelopeError extends Error {
  override readonly name: string = 'EnvelopeError';
}

/** The dump's key was wrapped in one mode and the restore was given data keys of the other. */
export class KeyModeMismatchError extends EnvelopeError {
  override readonly name = 'KeyModeMismatchError';
}

const nonceFor = (prefix: Uint8Array, counter: number, last: boolean) => {
  if (counter >= MAX_CHUNKS) throw new EnvelopeError('dump too large for one envelope');
  const nonce = Buffer.alloc(12);
  nonce.set(prefix, 0);
  nonce.writeUInt32BE(counter, PREFIX_BYTES);
  nonce[11] = last ? 1 : 0;
  return nonce;
};

const header = ({ mode, bytes: wrapped }: WrappedKey, prefix: Uint8Array, chunkBytes: number) => {
  if (wrapped.byteLength === 0 || wrapped.byteLength > 0xffff) {
    throw new EnvelopeError('wrapped key must be 1 to 65535 bytes');
  }
  const code = Object.hasOwn(MODE_CODES, mode) ? MODE_CODES[mode] : undefined;
  if (!code) throw new EnvelopeError('unknown key mode');
  const out = Buffer.alloc(ENVELOPE_MODE_BYTES + 2 + wrapped.byteLength + PREFIX_BYTES + 4);
  let at = 0;
  out.set(ENVELOPE_MAGIC, at);
  at += ENVELOPE_MAGIC.byteLength;
  out[at++] = code;
  out.writeUInt16BE(wrapped.byteLength, at);
  at += 2;
  out.set(wrapped, at);
  at += wrapped.byteLength;
  out.set(prefix, at);
  at += PREFIX_BYTES;
  out.writeUInt32BE(chunkBytes, at);
  return out;
};

const seal = (key: Uint8Array, nonce: Buffer, aad: Buffer, plain: Uint8Array) => {
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
};

/** Encrypts `source` under `key` (32 bytes); yields the header, then each sealed chunk. */
export async function* encryptStream(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  key: Uint8Array,
  wrapped: WrappedKey,
  chunkBytes = DEFAULT_CHUNK_BYTES,
): AsyncGenerator<Uint8Array> {
  if (key.byteLength !== 32) throw new EnvelopeError('data key must be 32 bytes');
  if (!Number.isInteger(chunkBytes) || chunkBytes < 1 || chunkBytes > MAX_CHUNK_BYTES) {
    throw new EnvelopeError(`chunk size must be 1 to ${MAX_CHUNK_BYTES} bytes`);
  }
  const aad = header(wrapped, randomBytes(PREFIX_BYTES), chunkBytes);
  const prefix = aad.subarray(aad.byteLength - 4 - PREFIX_BYTES, aad.byteLength - 4);
  yield aad;
  let pending = Buffer.alloc(0);
  let counter = 0;
  for await (const part of source) {
    pending = pending.byteLength === 0 ? Buffer.from(part) : Buffer.concat([pending, part]);
    // A chunk is sealed as "not last" only once more bytes are known to follow it.
    while (pending.byteLength > chunkBytes) {
      yield seal(key, nonceFor(prefix, counter++, false), aad, pending.subarray(0, chunkBytes));
      pending = pending.subarray(chunkBytes);
    }
  }
  yield seal(key, nonceFor(prefix, counter, true), aad, pending);
}

/**
 * The key mode and header size before the wrapped key, from the first bytes of a file (at least
 * `ENVELOPE_MODE_BYTES`, or 10 for a version 1 file). Nothing here is authenticated yet: the
 * whole header is the AAD of every chunk, so an altered mode fails the first tag check.
 */
export const envelopeModeOf = (start: Uint8Array): { mode: KeyMode; fixedBytes: number } => {
  const bytes = Buffer.from(start.buffer, start.byteOffset, start.byteLength);
  const magic = bytes.subarray(0, ENVELOPE_MAGIC.byteLength);
  if (magic.byteLength < ENVELOPE_MAGIC.byteLength) {
    throw new EnvelopeError('not a dump envelope: header is truncated');
  }
  if (magic.equals(Buffer.from(ENVELOPE_MAGIC_V1))) {
    return { mode: 'kms', fixedBytes: ENVELOPE_MAGIC_V1.byteLength };
  }
  if (!magic.equals(Buffer.from(ENVELOPE_MAGIC))) {
    throw new EnvelopeError('not a dump envelope: wrong magic');
  }
  if (bytes.byteLength < ENVELOPE_MODE_BYTES) {
    throw new EnvelopeError('not a dump envelope: header is truncated');
  }
  const code = bytes[ENVELOPE_MAGIC.byteLength];
  const mode = (Object.keys(MODE_CODES) as KeyMode[]).find((name) => MODE_CODES[name] === code);
  if (!mode) throw new EnvelopeError('not a dump envelope: unknown key mode');
  return { mode, fixedBytes: ENVELOPE_MODE_BYTES };
};

/** Reads the envelope header from `source`; returns it and the bytes read past it. */
const readHeader = async (iterator: AsyncIterator<Uint8Array>) => {
  let buffer = Buffer.alloc(0);
  const need = async (bytes: number) => {
    while (buffer.byteLength < bytes) {
      const next = await iterator.next();
      if (next.done) throw new EnvelopeError('not a dump envelope: header is truncated');
      buffer = Buffer.concat([buffer, next.value]);
    }
  };
  await need(ENVELOPE_MAGIC.byteLength);
  // A version 1 header is one byte shorter than the mode byte this asks for: ask in two steps.
  if (!buffer.subarray(0, ENVELOPE_MAGIC_V1.byteLength).equals(Buffer.from(ENVELOPE_MAGIC_V1))) {
    await need(ENVELOPE_MODE_BYTES);
  }
  const { mode, fixedBytes } = envelopeModeOf(buffer);
  await need(fixedBytes + 2);
  const wrappedBytes = buffer.readUInt16BE(fixedBytes);
  const total = fixedBytes + 2 + wrappedBytes + PREFIX_BYTES + 4;
  await need(total);
  const aad = Buffer.from(buffer.subarray(0, total));
  const wrapped: WrappedKey = {
    mode,
    bytes: aad.subarray(fixedBytes + 2, fixedBytes + 2 + wrappedBytes),
  };
  const prefix = aad.subarray(total - 4 - PREFIX_BYTES, total - 4);
  const chunkBytes = aad.readUInt32BE(total - 4);
  if (chunkBytes === 0 || chunkBytes > MAX_CHUNK_BYTES) {
    throw new EnvelopeError('not a dump envelope: chunk size out of range');
  }
  return { aad, wrapped, prefix, chunkBytes, rest: buffer.subarray(total) };
};

const open = (key: Uint8Array, nonce: Buffer, aad: Buffer, sealed: Uint8Array) => {
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.byteLength - TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(sealed.subarray(0, sealed.byteLength - TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new EnvelopeError(
      'dump envelope failed authentication (altered, reordered or truncated)',
    );
  }
};

/**
 * `unwrap` for `decryptStream` from one set of data keys: a dump whose key was wrapped in the
 * other mode is refused before any key is unwrapped, so a KMS blob never reaches the key-pair
 * code (or the reverse) and the error says what to supply instead.
 */
export const unwrapWith =
  (dataKeys: DataKeys) =>
  (wrapped: WrappedKey): Promise<Uint8Array> =>
    wrapped.mode === dataKeys.mode
      ? dataKeys.unwrap(wrapped.bytes)
      : Promise.reject(
          new KeyModeMismatchError(
            `the dump's data key was wrapped in ${wrapped.mode} mode; this restore has ${dataKeys.mode} data keys`,
          ),
        );

/** Decrypts an envelope; `unwrap` turns the wrapped data key into the key (see `unwrapWith`). */
export async function* decryptStream(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  unwrap: (wrapped: WrappedKey) => Promise<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const iterator = (async function* () {
    for await (const part of source) yield part;
  })();
  const { aad, wrapped, prefix, chunkBytes, rest } = await readHeader(iterator);
  const key = await unwrap(wrapped);
  try {
    const sealedBytes = chunkBytes + TAG_BYTES;
    let pending: Buffer = Buffer.from(rest);
    let counter = 0;
    for (;;) {
      while (pending.byteLength > sealedBytes) {
        yield open(key, nonceFor(prefix, counter++, false), aad, pending.subarray(0, sealedBytes));
        pending = pending.subarray(sealedBytes);
      }
      const next = await iterator.next();
      if (next.done) break;
      pending = Buffer.concat([pending, next.value]);
    }
    if (pending.byteLength < TAG_BYTES) throw new EnvelopeError('dump envelope is truncated');
    yield open(key, nonceFor(prefix, counter, true), aad, pending);
  } finally {
    key.fill(0);
  }
}
