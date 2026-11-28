import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Client-side encryption of a database dump before upload (TRX-011): AES-256-GCM under a fresh
 * data key per dump, the data key wrapped by KMS and stored in the file header. The body is
 * encrypted in chunks so a dump of any size streams through a fixed buffer, in the STREAM
 * construction (Hoang, Reyhanitabar, Rogaway, Vizár 2015; as Tink's streaming AEAD): each chunk
 * has its own nonce `prefix ‖ counter ‖ last`, and the header is authenticated with every chunk.
 * Reordered, repeated, altered or truncated chunks fail to decrypt, and so does a stream cut at a
 * chunk boundary, because only the final chunk carries the `last` flag.
 *
 * File layout (**Recommendation**, GAP-MOD00-40: no source fixes a format):
 *
 *     "1MMDUMP1"            8 bytes, magic and format version
 *     wrapped key length    uint16, big-endian
 *     wrapped key           the KMS CiphertextBlob
 *     nonce prefix          7 random bytes
 *     chunk size            uint32, big-endian (plaintext bytes per chunk)
 *     chunks                ciphertext ‖ 16-byte tag; every chunk is full but the last
 */

export const ENVELOPE_MAGIC = new TextEncoder().encode('1MMDUMP1');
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

export class EnvelopeError extends Error {
  override readonly name = 'EnvelopeError';
}

const nonceFor = (prefix: Uint8Array, counter: number, last: boolean) => {
  if (counter >= MAX_CHUNKS) throw new EnvelopeError('dump too large for one envelope');
  const nonce = Buffer.alloc(12);
  nonce.set(prefix, 0);
  nonce.writeUInt32BE(counter, PREFIX_BYTES);
  nonce[11] = last ? 1 : 0;
  return nonce;
};

const header = (wrapped: Uint8Array, prefix: Uint8Array, chunkBytes: number) => {
  if (wrapped.byteLength === 0 || wrapped.byteLength > 0xffff) {
    throw new EnvelopeError('wrapped key must be 1 to 65535 bytes');
  }
  const out = Buffer.alloc(ENVELOPE_MAGIC.byteLength + 2 + wrapped.byteLength + PREFIX_BYTES + 4);
  let at = 0;
  out.set(ENVELOPE_MAGIC, at);
  at += ENVELOPE_MAGIC.byteLength;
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
  wrapped: Uint8Array,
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
  await need(ENVELOPE_MAGIC.byteLength + 2);
  if (!buffer.subarray(0, ENVELOPE_MAGIC.byteLength).equals(Buffer.from(ENVELOPE_MAGIC))) {
    throw new EnvelopeError('not a dump envelope: wrong magic');
  }
  const wrappedBytes = buffer.readUInt16BE(ENVELOPE_MAGIC.byteLength);
  const total = ENVELOPE_MAGIC.byteLength + 2 + wrappedBytes + PREFIX_BYTES + 4;
  await need(total);
  const aad = Buffer.from(buffer.subarray(0, total));
  const wrapped = aad.subarray(
    ENVELOPE_MAGIC.byteLength + 2,
    ENVELOPE_MAGIC.byteLength + 2 + wrappedBytes,
  );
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

/** Decrypts an envelope; `unwrap` turns the wrapped data key into the key (KMS Decrypt). */
export async function* decryptStream(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  unwrap: (wrapped: Uint8Array) => Promise<Uint8Array>,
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
