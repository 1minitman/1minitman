import { describe, expect, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import type { DataKeys } from './data-keys';
import {
  decryptStream,
  ENVELOPE_MAGIC,
  ENVELOPE_MAGIC_V1,
  envelopeModeOf,
  EnvelopeError,
  encryptStream,
  KeyModeMismatchError,
  MAX_CHUNK_BYTES,
  unwrapWith,
  type WrappedKey,
} from './envelope';

const key = new Uint8Array(randomBytes(32));
const wrapped: WrappedKey = { mode: 'kms', bytes: new Uint8Array(randomBytes(40)) };
const unwrap = () => Promise.resolve(new Uint8Array(key));
const CHUNK = 64;

async function* from(...parts: Uint8Array[]) {
  for (const part of parts) yield part;
}
const collect = async (source: AsyncIterable<Uint8Array>) => {
  const out: Uint8Array[] = [];
  for await (const part of source) out.push(part);
  return Buffer.concat(out);
};
const seal = (plain: Uint8Array, pieces = 3) => {
  const size = Math.ceil(plain.byteLength / pieces) || 1;
  const parts = Array.from({ length: pieces }, (_, i) => plain.subarray(i * size, (i + 1) * size));
  return collect(encryptStream(from(...parts), key, wrapped, CHUNK));
};
const headerBytes = ENVELOPE_MAGIC.byteLength + 1 + 2 + wrapped.bytes.byteLength + 7 + 4;

describe('dump envelope', () => {
  for (const size of [0, 1, CHUNK - 1, CHUNK, CHUNK + 1, CHUNK * 3, CHUNK * 3 + 17]) {
    test(`round-trips ${size} bytes`, async () => {
      const plain = new Uint8Array(randomBytes(size));
      const sealed = await seal(plain);
      expect(sealed.subarray(0, ENVELOPE_MAGIC.byteLength)).toEqual(Buffer.from(ENVELOPE_MAGIC));
      expect(await collect(decryptStream(from(sealed), unwrap))).toEqual(Buffer.from(plain));
    });
  }

  test('the plaintext does not appear in the file', async () => {
    const plain = new TextEncoder().encode('PGDMP secret-looking row data '.repeat(20));
    const sealed = await seal(plain);
    expect(sealed.includes(Buffer.from('PGDMP'))).toBe(false);
    expect(sealed.includes(Buffer.from('secret-looking'))).toBe(false);
  });

  test('decrypts when the file arrives one byte at a time', async () => {
    const plain = new Uint8Array(randomBytes(CHUNK * 2 + 5));
    const sealed = await seal(plain);
    const bytes = [...sealed].map((b) => new Uint8Array([b]));
    expect(await collect(decryptStream(from(...bytes), unwrap))).toEqual(Buffer.from(plain));
  });

  const refused = (sealed: Uint8Array) =>
    expect(collect(decryptStream(from(sealed), unwrap))).rejects.toBeInstanceOf(EnvelopeError);

  test('an altered byte, a cut at a chunk boundary and swapped chunks are refused', async () => {
    const sealed = await seal(new Uint8Array(randomBytes(CHUNK * 3 + 10)));
    const altered = Buffer.from(sealed);
    altered[headerBytes + 5]! ^= 1;
    await refused(altered);
    const sealedChunk = CHUNK + 16;
    await refused(sealed.subarray(0, headerBytes + sealedChunk * 2));
    const swapped = Buffer.concat([
      sealed.subarray(0, headerBytes),
      sealed.subarray(headerBytes + sealedChunk, headerBytes + sealedChunk * 2),
      sealed.subarray(headerBytes, headerBytes + sealedChunk),
      sealed.subarray(headerBytes + sealedChunk * 2),
    ]);
    await refused(swapped);
    const otherHeader = Buffer.from(sealed);
    otherHeader[ENVELOPE_MAGIC.byteLength + 3]! ^= 1; // inside the wrapped key: authenticated
    await refused(otherHeader);
    const otherMode = Buffer.from(sealed);
    otherMode[ENVELOPE_MAGIC.byteLength] = 2; // kms to keypair: the mode byte is authenticated too
    await refused(otherMode);
  });

  test('a file that is not an envelope is refused before any key is unwrapped', async () => {
    let unwrapped = false;
    const spy = () => {
      unwrapped = true;
      return unwrap();
    };
    await expect(
      collect(decryptStream(from(new TextEncoder().encode('PGDMP plain dump')), spy)),
    ).rejects.toThrow('wrong magic');
    await expect(collect(decryptStream(from(new Uint8Array(3)), spy))).rejects.toThrow('truncated');
    expect(unwrapped).toBe(false);
  });

  test('refuses a key that is not 32 bytes', async () => {
    await expect(
      collect(encryptStream(from(new Uint8Array(1)), new Uint8Array(16), wrapped)),
    ).rejects.toThrow('32 bytes');
  });

  test('a chunk size out of range is refused on both sides, before any key is unwrapped', async () => {
    await expect(collect(encryptStream(from(new Uint8Array(1)), key, wrapped, 0))).rejects.toThrow(
      'chunk size',
    );
    await expect(
      collect(encryptStream(from(new Uint8Array(1)), key, wrapped, MAX_CHUNK_BYTES + 1)),
    ).rejects.toThrow('chunk size');
    // An altered header naming a 4 GiB chunk must not make the restore buffer the whole file.
    const sealed = Buffer.from(await seal(new Uint8Array(randomBytes(CHUNK * 2))));
    sealed.writeUInt32BE(0xffffffff, headerBytes - 4);
    let unwrapped = false;
    const spy = () => {
      unwrapped = true;
      return unwrap();
    };
    await expect(collect(decryptStream(from(sealed), spy))).rejects.toThrow('out of range');
    expect(unwrapped).toBe(false);
  });

  test('the header records the key mode, read back before any key is unwrapped', async () => {
    const sealed = await seal(new Uint8Array(randomBytes(10)));
    expect(envelopeModeOf(sealed)).toEqual({ mode: 'kms', fixedBytes: 9 });
    const pairSealed = await collect(
      encryptStream(from(new Uint8Array(1)), key, { mode: 'keypair', bytes: wrapped.bytes }),
    );
    expect(envelopeModeOf(pairSealed).mode).toBe('keypair');
    const seen: WrappedKey[] = [];
    await collect(
      decryptStream(from(pairSealed), (w) => {
        seen.push(w);
        return unwrap();
      }),
    );
    expect(seen).toEqual([{ mode: 'keypair', bytes: Buffer.from(wrapped.bytes) }]);

    const unknownMode = Buffer.from(sealed);
    unknownMode[ENVELOPE_MAGIC.byteLength] = 9;
    expect(() => envelopeModeOf(unknownMode)).toThrow('unknown key mode');
    expect(() => envelopeModeOf(sealed.subarray(0, 8))).toThrow('truncated');
    expect(() => envelopeModeOf(sealed.subarray(0, 3))).toThrow('truncated');
    expect(() => envelopeModeOf(new TextEncoder().encode('PGDMP plain dump'))).toThrow(
      'wrong magic',
    );
    await expect(
      collect(
        encryptStream(from(new Uint8Array(1)), key, {
          mode: 'other' as 'kms',
          bytes: wrapped.bytes,
        }),
      ),
    ).rejects.toThrow('unknown key mode');
    // A name inherited from Object.prototype is not a mode either.
    await expect(
      collect(
        encryptStream(from(new Uint8Array(1)), key, {
          mode: 'toString' as 'kms',
          bytes: wrapped.bytes,
        }),
      ),
    ).rejects.toThrow('unknown key mode');
  });

  test('unwrapWith refuses a dump of the other mode before the data keys see it', async () => {
    let unwrapped = 0;
    const keys = (mode: 'kms' | 'keypair'): DataKeys => ({
      mode,
      generate: () => Promise.reject(new Error('not used')),
      unwrap: () => {
        unwrapped += 1;
        return unwrap();
      },
    });
    const kmsDump = await seal(new Uint8Array(randomBytes(5)));
    const error = await collect(decryptStream(from(kmsDump), unwrapWith(keys('keypair')))).then(
      () => new Error('expected a refusal'),
      (caught: unknown) => caught as Error,
    );
    expect(error).toBeInstanceOf(KeyModeMismatchError);
    expect(error).toBeInstanceOf(EnvelopeError);
    expect(error.message).toBe(
      "the dump's data key was wrapped in kms mode; this restore has keypair data keys",
    );
    expect(unwrapped).toBe(0);
    expect(await collect(decryptStream(from(kmsDump), unwrapWith(keys('kms'))))).toHaveLength(5);
    expect(unwrapped).toBe(1);
  });

  test('a version 1 file (no mode byte) is still read, as kms', async () => {
    // Built by hand in the version 1 layout: magic, wrapped key length, wrapped key, nonce
    // prefix, chunk size, then one final chunk.
    const prefix = randomBytes(7);
    const v1Header = Buffer.alloc(ENVELOPE_MAGIC_V1.byteLength + 2 + wrapped.bytes.byteLength + 11);
    v1Header.set(ENVELOPE_MAGIC_V1, 0);
    v1Header.writeUInt16BE(wrapped.bytes.byteLength, 8);
    v1Header.set(wrapped.bytes, 10);
    v1Header.set(prefix, 10 + wrapped.bytes.byteLength);
    v1Header.writeUInt32BE(CHUNK, 17 + wrapped.bytes.byteLength);
    const nonce = Buffer.concat([prefix, Buffer.from([0, 0, 0, 0, 1])]);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(v1Header);
    const plain = Buffer.from('PGDMP version one');
    const v1 = Buffer.concat([v1Header, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    expect(envelopeModeOf(v1)).toEqual({ mode: 'kms', fixedBytes: 8 });
    const seen: WrappedKey[] = [];
    const bytes = [...v1].map((b) => new Uint8Array([b]));
    const out = await collect(
      decryptStream(from(...bytes), (w) => {
        seen.push(w);
        return unwrap();
      }),
    );
    expect(out).toEqual(plain);
    expect(seen[0]?.mode).toBe('kms');
  });
});
