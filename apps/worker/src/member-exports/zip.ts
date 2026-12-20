import { createHash } from 'node:crypto';
import { Zip, ZipPassThrough } from 'fflate';

// The member export archive (MOD-16-WRK-01, P-0691; coordinator, 18 Dec 2026): a standard ZIP
// written with fflate's streaming Zip so it opens on macOS, Windows and phones. Every entry is
// stored, not compressed (ZipPassThrough): photos are compressed already and the JSON is small.
// The archive streams to a file as it is built, so a large export never sits in memory whole.

/** fflate writes no zip64 records: an archive must stay under 4 GiB (otherwise `too_large`). */
export const MAX_ARCHIVE_BYTES = 0xffff_ffff;

export class ArchiveTooLarge extends Error {
  constructor() {
    super('too_large');
  }
}

export interface ArchiveEntry {
  /** The path inside the archive, with forward slashes (`photos/1.jpg`). */
  name: string;
  /** The entry's bytes, in order. */
  chunks: () => AsyncIterable<Uint8Array>;
}

export interface WrittenArchive {
  bytes: number;
  sha256: string;
  entries: number;
}

/** Writes `entries` as a ZIP to `path`; answers its size, SHA-256 and entry count. */
export const writeArchive = async (
  path: string,
  entries: AsyncIterable<ArchiveEntry> | Iterable<ArchiveEntry>,
  /** Tests only: a lower ceiling than the format's. */
  maxBytes: number = MAX_ARCHIVE_BYTES,
): Promise<WrittenArchive> => {
  const writer = Bun.file(path).writer();
  const hash = createHash('sha256');
  let bytes = 0;
  let failure: Error | null = null;
  let pending: Promise<unknown> = Promise.resolve();
  const zip = new Zip((error, chunk) => {
    if (error) {
      failure ??= error;
      return;
    }
    bytes += chunk.length;
    if (bytes > maxBytes) {
      failure ??= new ArchiveTooLarge();
      return;
    }
    hash.update(chunk);
    const written = writer.write(chunk);
    if (written instanceof Promise) pending = pending.then(() => written);
  });
  let count = 0;
  try {
    for await (const entry of entries) {
      const file = new ZipPassThrough(entry.name);
      zip.add(file);
      for await (const chunk of entry.chunks()) {
        if (failure) throw failure;
        file.push(chunk);
        await pending;
      }
      file.push(new Uint8Array(0), true);
      count += 1;
      if (failure) throw failure;
    }
    zip.end();
    await pending;
    if (failure) throw failure;
  } finally {
    await writer.end();
  }
  return { bytes, sha256: hash.digest('hex'), entries: count };
};

/** One chunk: for an entry whose bytes are already in hand (JSON, the README). */
export const bytesOf = (data: Uint8Array | string) =>
  async function* () {
    yield typeof data === 'string' ? new TextEncoder().encode(data) : data;
  };
