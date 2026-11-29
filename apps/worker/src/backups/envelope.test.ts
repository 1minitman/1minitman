import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  decryptStream,
  ENVELOPE_MAGIC,
  EnvelopeError,
  encryptStream,
  MAX_CHUNK_BYTES,
} from './envelope';

const key = new Uint8Array(randomBytes(32));
const wrapped = new Uint8Array(randomBytes(40));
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
const headerBytes = ENVELOPE_MAGIC.byteLength + 2 + wrapped.byteLength + 7 + 4;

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
});
