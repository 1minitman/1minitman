import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { ArchiveTooLarge, bytesOf, writeArchive } from './zip';

// The archive must open with a reader other than the one that wrote it (coordinator, 18 Dec 2026):
// `unzip` (Info-ZIP) lists and extracts what fflate wrote.

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

const unzip = (...args: string[]) => {
  const out = Bun.spawnSync(['unzip', ...args]);
  return { code: out.exitCode, text: out.stdout.toString() };
};

describe('the member export archive', () => {
  test('a stored ZIP that an independent reader lists and extracts byte for byte', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zip-test-'));
    dirs.push(dir);
    const path = join(dir, 'export.zip');
    const photo = new Uint8Array(70_000).map((_, i) => (i * 7) % 256);
    const written = await writeArchive(path, [
      { name: 'README.txt', chunks: bytesOf('Your data, as of today.\n') },
      { name: 'profile.json', chunks: bytesOf(JSON.stringify({ first_name: 'Ada' })) },
      {
        name: 'photos/1.jpg',
        chunks: async function* () {
          yield photo.subarray(0, 30_000);
          yield photo.subarray(30_000);
        },
      },
    ]);
    expect(written.entries).toBe(3);
    expect(written.bytes).toBe(Bun.file(path).size);
    expect(written.sha256).toMatch(/^[0-9a-f]{64}$/);

    const listed = unzip('-l', path);
    expect(listed.code).toBe(0);
    for (const name of ['README.txt', 'profile.json', 'photos/1.jpg']) {
      expect(listed.text).toContain(name);
    }
    expect(unzip('-t', path).code).toBe(0);
    expect(unzip('-p', path, 'profile.json').text).toBe('{"first_name":"Ada"}');
    const extracted = Bun.spawnSync(['unzip', '-p', path, 'photos/1.jpg']).stdout;
    expect(new Uint8Array(extracted)).toEqual(photo);
  });

  test('an empty export is still a valid archive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zip-test-'));
    dirs.push(dir);
    const path = join(dir, 'empty.zip');
    const written = await writeArchive(path, [{ name: 'README.txt', chunks: bytesOf('') }]);
    expect(written.entries).toBe(1);
    expect(unzip('-t', path).code).toBe(0);
  });

  test('an archive past its ceiling stops as too_large', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'zip-test-'));
    dirs.push(dir);
    const big = new Uint8Array(10_000);
    const written = writeArchive(
      join(dir, 'big.zip'),
      [
        { name: 'a.bin', chunks: bytesOf(big) },
        { name: 'b.bin', chunks: bytesOf(big) },
      ],
      4_096,
    );
    await expect(written).rejects.toBeInstanceOf(ArchiveTooLarge);
    expect(await written.catch((error: Error) => error.message)).toBe('too_large');
  });
});
