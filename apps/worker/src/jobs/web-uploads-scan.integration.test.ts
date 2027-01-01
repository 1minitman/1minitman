import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseTestsReady, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import {
  placeholderUploadScanner,
  type ScanVerdict,
  type UploadScanner,
} from '../web-uploads/scanner';
import {
  attachmentIds,
  insertSubmission,
  insertUpload,
  listedFor,
  madeRows,
  memoryWebUploadStore,
  removeRows,
} from '../web-uploads/test-support';
import { createWebUploadsScan, scanPendingUploads, scanUpload } from './web-uploads-scan';

// web_uploads.scan as app_worker (MOD-14-WRK-01, P-0567; TRX-352; plan §9 "Worker": scan marks
// clean files, an infected file). The bucket is an in-memory stand-in; every run is scoped to this
// file's uploads (`onlyIds`), since the API suites add pending uploads to the same database.

/** A JPEG with an EXIF segment (APP1), a quantisation table and a scan. */
const EXIF = [0xff, 0xe1, 0x00, 0x06, 0x45, 0x78, 0x69, 0x66];
const QUANT = [0xff, 0xdb, 0x00, 0x04, 0x01, 0x02];
const SCAN = [0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9];
const jpeg = () => Uint8Array.from([0xff, 0xd8, ...EXIF, ...QUANT, ...SCAN]);
const png = () => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const fixedScanner = (verdict: ScanVerdict) => {
  const seen: string[] = [];
  const scanner: UploadScanner = {
    scan: ({ mimeType }) => {
      seen.push(mimeType);
      return Promise.resolve(verdict);
    },
  };
  return { scanner, seen };
};

describe.skipIf(!databaseTestsReady)('web_uploads.scan', () => {
  let worker: Database;
  const made = madeRows();

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await removeRows(worker, made);
    await worker.close();
  });

  const state = async (id: string) => {
    const [row] = await worker.sql<
      { scan_status: string; exif_stripped: boolean; scanned: boolean }[]
    >`SELECT scan_status, exif_stripped, scanned_at IS NOT NULL AS scanned
        FROM web_uploads WHERE id = ${id}::uuid`;
    return row;
  };

  test('scan marks clean files: a JPEG loses its metadata outside production, a PNG is kept as it is', async () => {
    const { store, objects, puts } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, { bytes: jpeg() });
    const shot = await insertUpload(worker, made, objects, { mimeType: 'image/png', bytes: png() });
    const outcome = await scanPendingUploads(worker, store, {
      scanner: placeholderUploadScanner('staging'),
      appEnv: 'staging',
      onlyIds: [photo.id, shot.id],
    });
    expect(outcome).toEqual({ clean: 2, infected: 0, rejectedType: 0, unavailable: 0, missing: 0 });
    expect(await state(photo.id)).toEqual({
      scan_status: 'clean',
      exif_stripped: true,
      scanned: true,
    });
    expect(await state(shot.id)).toEqual({
      scan_status: 'clean',
      exif_stripped: false,
      scanned: true,
    });
    expect([...objects.get(photo.key)!]).toEqual([0xff, 0xd8, ...QUANT, ...SCAN]);
    expect(puts).toEqual([photo.key]);
    // The size and SHA-256 recorded are the stored object's, after the rewrite (GAP-MOD14-40).
    const recorded = async (id: string) =>
      (
        await worker.sql<{ bytes: number; sha: string }[]>`
          SELECT bytes, encode(sha256, 'hex') AS sha FROM web_uploads WHERE id = ${id}::uuid`
      )[0]!;
    for (const { id, key } of [photo, shot]) {
      const stored = objects.get(key)!;
      expect(await recorded(id)).toEqual({
        bytes: stored.byteLength,
        sha: createHash('sha256').update(stored).digest('hex'),
      });
    }
  });

  test('P-1179: a story photo loses its EXIF (GPS included) and XMP location before it is clean; production keeps it pending', async () => {
    const ascii = (text: string) => [...new TextEncoder().encode(text)];
    /** An APPn segment of `body` (its length counts the two length bytes). */
    const segment = (marker: number, body: number[]) => [
      0xff,
      marker,
      (body.length + 2) >> 8,
      (body.length + 2) & 0xff,
      ...body,
    ];
    // EXIF with a GPS IFD pointer (tag 0x8825) and coordinates, and an XMP packet with a location.
    const exifGps = segment(0xe1, [
      ...ascii('Exif\0\0MM\0*\0\0\0\x08\0\x01'),
      0x88,
      0x25,
      0x00,
      0x04,
      0x00,
      0x00,
      0x00,
      0x01,
      0x00,
      0x00,
      0x00,
      0x1a,
      ...ascii('GPSLatitude 6.5244 N GPSLongitude 3.3792 E'),
    ]);
    const xmp = segment(0xe1, [
      ...ascii('http://ns.adobe.com/xap/1.0/\0<exif:GPSLatitude>6,31.46N</exif:GPSLatitude>'),
    ]);
    const comment = segment(0xfe, ascii('Taken at 12 Admiralty Way, Lekki'));
    const photoBytes = Uint8Array.from([
      0xff,
      0xd8,
      ...exifGps,
      ...xmp,
      ...comment,
      ...QUANT,
      ...SCAN,
    ]);
    const { store, objects } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, {
      purpose: 'story_photo',
      bytes: photoBytes,
    });
    const outcome = await scanPendingUploads(worker, store, {
      scanner: placeholderUploadScanner('staging'),
      appEnv: 'staging',
      onlyIds: [photo.id],
    });
    expect(outcome).toMatchObject({ clean: 1 });
    expect(await state(photo.id)).toEqual({
      scan_status: 'clean',
      exif_stripped: true,
      scanned: true,
    });
    const stored = objects.get(photo.key)!;
    expect([...stored]).toEqual([0xff, 0xd8, ...QUANT, ...SCAN]);
    const text = new TextDecoder('latin1').decode(stored);
    for (const trace of ['Exif', 'GPS', 'xap', 'Admiralty']) expect(text).not.toContain(trace);
    // In production nothing re-encodes images yet (DEC-036): a story photo stays pending, unusable.
    const prod = memoryWebUploadStore();
    const held = await insertUpload(worker, made, prod.objects, {
      purpose: 'story_photo',
      bytes: photoBytes,
    });
    await scanPendingUploads(worker, prod.store, {
      scanner: fixedScanner('clean').scanner,
      appEnv: 'production',
      onlyIds: [held.id],
    });
    expect((await state(held.id))!.scan_status).toBe('pending');
    expect([...prod.objects.get(held.key)!]).toEqual([...photoBytes]);
  });

  test('bytes that are not the declared type are rejected_type, in production too, and never reach the scanner', async () => {
    const { store, objects } = memoryWebUploadStore();
    const wrong = await insertUpload(worker, made, objects, { bytes: png() });
    const pdf = await insertUpload(worker, made, objects, {
      mimeType: 'application/pdf',
      bytes: new TextEncoder().encode('MZ not a pdf'),
    });
    const { scanner, seen } = fixedScanner('clean');
    const outcome = await scanPendingUploads(worker, store, {
      scanner,
      appEnv: 'production',
      onlyIds: [wrong.id, pdf.id],
    });
    expect(outcome.rejectedType).toBe(2);
    expect(seen).toEqual([]);
    expect((await state(wrong.id))?.scan_status).toBe('rejected_type');
    expect((await state(pdf.id))?.scanned).toBe(true);
  });

  test('P-1055: a PDF that acts on open or a DOCX that is only a zip is rejected_type, before the scanner', async () => {
    const { store, objects } = memoryWebUploadStore();
    const acting = await insertUpload(worker, made, objects, {
      mimeType: 'application/pdf',
      bytes: new TextEncoder().encode(
        '%PDF-1.7\n1 0 obj << /Type /Catalog /OpenAction 2 0 R >> endobj\n%%EOF\n',
      ),
    });
    const anyZip = await insertUpload(worker, made, objects, {
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      bytes: Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]),
    });
    const plain = await insertUpload(worker, made, objects, {
      mimeType: 'application/pdf',
      bytes: new TextEncoder().encode('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n'),
    });
    const { scanner, seen } = fixedScanner('clean');
    const outcome = await scanPendingUploads(worker, store, {
      scanner,
      appEnv: 'production',
      onlyIds: [acting.id, anyZip.id, plain.id],
    });
    expect(outcome).toEqual({ clean: 1, infected: 0, rejectedType: 2, unavailable: 0, missing: 0 });
    expect(seen).toHaveLength(1);
    expect((await state(acting.id))?.scan_status).toBe('rejected_type');
    expect((await state(anyZip.id))?.scan_status).toBe('rejected_type');
    expect((await state(plain.id))?.scan_status).toBe('clean');
  });

  test('in production an image stays pending even when the scanner says clean; a PDF is marked clean', async () => {
    const { store, objects, puts } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, { bytes: jpeg() });
    const shot = await insertUpload(worker, made, objects, { mimeType: 'image/png', bytes: png() });
    const doc = await insertUpload(worker, made, objects, {
      mimeType: 'application/pdf',
      bytes: new TextEncoder().encode('%PDF-1.4 synthetic'),
    });
    const outcome = await scanPendingUploads(worker, store, {
      scanner: fixedScanner('clean').scanner,
      appEnv: 'production',
      onlyIds: [photo.id, shot.id, doc.id],
    });
    expect(outcome).toMatchObject({ clean: 1, unavailable: 2 });
    expect(await state(photo.id)).toEqual({
      scan_status: 'pending',
      exif_stripped: false,
      scanned: false,
    });
    expect(await state(shot.id)).toEqual({
      scan_status: 'pending',
      exif_stripped: false,
      scanned: false,
    });
    expect(await state(doc.id)).toMatchObject({ scan_status: 'clean' });
    expect(puts).toEqual([]);
  });

  test('an infected file is marked infected, not clean', async () => {
    const { store, objects } = memoryWebUploadStore();
    const bad = await insertUpload(worker, made, objects, {
      mimeType: 'application/pdf',
      bytes: new TextEncoder().encode('%PDF-1.4 synthetic'),
    });
    const outcome = await scanPendingUploads(worker, store, {
      scanner: fixedScanner('infected').scanner,
      appEnv: 'staging',
      onlyIds: [bad.id],
    });
    expect(outcome.infected).toBe(1);
    expect(await state(bad.id)).toEqual({
      scan_status: 'infected',
      exif_stripped: false,
      scanned: true,
    });
  });

  test('the production placeholder leaves a good file pending and untouched; a missing object stays pending', async () => {
    const { store, objects, puts } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, { bytes: jpeg() });
    const never = await insertUpload(worker, made, objects);
    const outcome = await scanPendingUploads(worker, store, {
      scanner: placeholderUploadScanner('production'),
      appEnv: 'production',
      onlyIds: [photo.id, never.id],
    });
    expect(outcome).toEqual({ clean: 0, infected: 0, rejectedType: 0, unavailable: 1, missing: 1 });
    expect(await state(photo.id)).toEqual({
      scan_status: 'pending',
      exif_stripped: false,
      scanned: false,
    });
    expect((await state(never.id))?.scan_status).toBe('pending');
    expect(puts).toEqual([]);
  });

  test('a clean upload attached to a submission is listed in attachment_ids once (GAP-MOD14-33)', async () => {
    const { store, objects } = memoryWebUploadStore();
    const submission = await insertSubmission(worker, made);
    const evidence = await insertUpload(worker, made, objects, {
      bytes: png(),
      mimeType: 'image/png',
      attachTo: submission,
    });
    const run = () =>
      scanPendingUploads(worker, store, {
        scanner: placeholderUploadScanner('staging'),
        appEnv: 'staging',
        onlyIds: [evidence.id],
      });
    await run();
    expect(await attachmentIds(worker, submission)).toEqual([evidence.id]);
    // A second run finds nothing pending; a rescan of the same upload does not list it twice.
    expect((await run()).clean).toBe(0);
    await worker.sql`UPDATE web_uploads SET scan_status = 'pending', scanned_at = NULL
                      WHERE id = ${evidence.id}::uuid`;
    expect((await run()).clean).toBe(1);
    expect(await attachmentIds(worker, submission)).toEqual([evidence.id]);
  });

  /** 'free' when no transaction holds the row, else the SQLSTATE (55P03: locked). */
  const rowLock = async (id: string): Promise<string> => {
    try {
      await worker.sql.begin(async (tx) => {
        await tx`SELECT id FROM web_uploads WHERE id = ${id}::uuid FOR UPDATE NOWAIT`;
      });
      return 'free';
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  };

  // P-1406 (TRX-1181): the storage calls and the scan run with no transaction open; the result is
  // written in one short transaction afterwards.
  test('P-1406: no transaction holds the row while storage and the scanner are called', async () => {
    const seen: string[] = [];
    let photo = { id: '', key: '' };
    const watched = memoryWebUploadStore({
      before: async (call, key) => {
        if (key === photo.key) seen.push(`${call} ${await rowLock(photo.id)}`);
      },
    });
    photo = await insertUpload(worker, made, watched.objects, { bytes: jpeg() });
    const scanner: UploadScanner = {
      scan: async () => {
        seen.push(`scan ${await rowLock(photo.id)}`);
        return 'clean';
      },
    };
    expect(
      await scanPendingUploads(worker, watched.store, {
        scanner,
        appEnv: 'staging',
        onlyIds: [photo.id],
      }),
    ).toMatchObject({ clean: 1 });
    expect(seen).toEqual(['get free', 'scan free', 'put free']);
    expect((await state(photo.id))?.scan_status).toBe('clean');
  });

  test('P-1406: an upload purged while its JPEG was rewritten: taken, and the rewritten object is deleted again', async () => {
    const { store, objects, puts, deletes } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, { bytes: jpeg() });
    const result = await scanUpload(worker, store, photo.id, {
      scanner: placeholderUploadScanner('staging'),
      appEnv: 'staging',
      deleteTimeoutMs: 1_000,
      transferTimeoutMs: 1_000,
      // web_uploads.purge takes the row (and its object) between the rewrite and the write.
      beforeWrite: async () => {
        await worker.sql`DELETE FROM web_uploads WHERE id = ${photo.id}::uuid`;
        objects.delete(photo.key);
      },
    });
    expect(result).toBe('taken');
    expect(puts).toEqual([photo.key]);
    // The rewrite had put the object back: deleted again, and not left listed.
    expect(deletes).toEqual([photo.key]);
    expect(objects.has(photo.key)).toBe(false);
    expect([...(await listedFor(worker, [photo.key]))]).toEqual([]);
  });

  test('P-1406: an upload scanned by another run meanwhile is taken, its result never written twice', async () => {
    const { store, objects, deletes } = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, objects, { bytes: jpeg() });
    const result = await scanUpload(worker, store, photo.id, {
      scanner: fixedScanner('infected').scanner,
      appEnv: 'staging',
      beforeWrite: async () => {
        await worker.sql`UPDATE web_uploads SET scan_status = 'clean', scanned_at = now()
                          WHERE id = ${photo.id}::uuid`;
      },
    });
    expect(result).toBe('taken');
    expect((await state(photo.id))?.scan_status).toBe('clean');
    expect(deletes).toEqual([]);
    expect(objects.has(photo.key)).toBe(true);
  });

  test('a storage failure rolls the claim back: the upload stays pending for the next sweep', async () => {
    const seed = memoryWebUploadStore();
    const photo = await insertUpload(worker, made, seed.objects, { bytes: jpeg() });
    const failing = memoryWebUploadStore({ failOn: photo.key });
    await expect(
      scanPendingUploads(worker, failing.store, {
        scanner: placeholderUploadScanner('staging'),
        appEnv: 'staging',
        onlyIds: [photo.id],
      }),
    ).rejects.toThrow('503');
    expect((await state(photo.id))?.scan_status).toBe('pending');
  });

  test('the job sweeps in batches and logs counts only', async () => {
    const { storage, objects } = memoryWebUploadStore();
    const ids: string[] = [];
    const keys: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const upload = await insertUpload(worker, made, objects, {
        bytes: png(),
        mimeType: 'image/png',
      });
      ids.push(upload.id);
      keys.push(upload.key);
    }
    const empty = memoryWebUploadStore();
    const capped = await scanPendingUploads(worker, empty.store, {
      scanner: placeholderUploadScanner('staging'),
      appEnv: 'staging',
      batchSize: 2,
      onlyIds: ids,
    });
    // A store without the objects: all three are looked at across two batches, none is found.
    expect(capped.missing).toBe(3);
    const logger = recordingLogger();
    await createWebUploadsScan({
      storage,
      scanner: placeholderUploadScanner('staging'),
      appEnv: 'staging',
      onlyIds: ids,
    }).handle({}, { database: worker, logger });
    for (const id of ids) expect((await state(id))?.scan_status).toBe('clean');
    const line = logger.lines.find((l) => l.message === 'web uploads scanned');
    expect(line?.fields).toMatchObject({ clean: 3, infected: 0, rejected_type: 0 });
    const text = JSON.stringify(logger.lines);
    for (const value of [...ids, ...keys]) expect(text).not.toContain(value);
  });
});
