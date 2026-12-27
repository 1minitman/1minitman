import { afterAll, describe, expect, test } from 'bun:test';
import { startLocalS3 } from '@1minitman/storage/testing';
import {
  entryMac,
  entrySignature,
  ERASURE_LOG_PREFIX,
  erasureLogKey,
  erasureLogTarget,
  listErasureLog,
  parseErasureLogEntry,
  writeErasureLogEntry,
  type ErasureLogEntry,
} from './log';

// The erasure log (P-1060, TRX-836): its keys, its entries and its listing, on the S3 double.

const s3 = startLocalS3();
afterAll(() => s3.stop());
const targetFor = (bucket: string) => ({
  endpoint: s3.endpoint,
  credentials: { ...s3.credentials, region: 'auto' },
  bucket,
});

const entry = (n: number): ErasureLogEntry => ({
  deletion_id: `0193e000-0000-7000-8000-00000000000${n}`,
  user_id: `0193e000-0000-7000-8000-0000000000a${n}`,
  executed_at: `2026-12-0${n}T04:40:00.123Z`,
});

describe('erasure log', () => {
  test('the key is erasure-log/<executed_at>_<deletion_id>.json', () => {
    expect(erasureLogKey(entry(1))).toBe(
      'erasure-log/2026-12-01T04:40:00.123Z_0193e000-0000-7000-8000-000000000001.json',
    );
  });

  test('an entry round-trips with ids and time only', async () => {
    const target = targetFor('round-trip');
    const key = await writeErasureLogEntry(target, entry(2));
    expect(key).toBe(erasureLogKey(entry(2)));
    const stored = s3.objects.get(`round-trip/${key}`)!;
    expect(stored.contentType).toBe('application/json');
    expect(JSON.parse(new TextDecoder().decode(stored.body))).toEqual({ ...entry(2) });
    expect(await listErasureLog(target)).toEqual({ entries: [entry(2)], malformed: 0 });
    // Writing it again replaces the same object.
    await writeErasureLogEntry(target, entry(2));
    expect(await listErasureLog(target)).toEqual({ entries: [entry(2)], malformed: 0 });
  });

  test('malformed objects are skipped and counted', async () => {
    const target = targetFor('malformed');
    await writeErasureLogEntry(target, entry(3));
    await writeErasureLogEntry(target, entry(4));
    const seed = (key: string, text: string) =>
      s3.seed('malformed', key, new TextEncoder().encode(text), 'application/json');
    seed(`${ERASURE_LOG_PREFIX}not-json.json`, '{not json');
    seed(`${ERASURE_LOG_PREFIX}readme.txt`, 'hello');
    // A valid entry under a key that is not its own.
    seed(`${ERASURE_LOG_PREFIX}moved.json`, JSON.stringify(entry(5)));
    // Fields missing or of the wrong shape.
    seed(
      erasureLogKey({ ...entry(6), user_id: 'someone' }),
      JSON.stringify({ ...entry(6), user_id: 'someone' }),
    );
    // Another prefix is not read.
    seed('daily/2026-12-01.pgdump.enc', 'x');
    const { entries, malformed } = await listErasureLog(target);
    expect(entries).toEqual([entry(3), entry(4)]);
    expect(malformed).toBe(4);
  });

  test('parseErasureLogEntry refuses anything but the three fields of the right shape', () => {
    expect(parseErasureLogEntry(JSON.stringify(entry(1)))).toEqual(entry(1));
    expect(parseErasureLogEntry('null')).toBeNull();
    expect(parseErasureLogEntry('[]')).toBeNull();
    expect(
      parseErasureLogEntry(JSON.stringify({ ...entry(1), executed_at: 'yesterday' })),
    ).toBeNull();
    expect(
      parseErasureLogEntry(
        JSON.stringify({ ...entry(1), deletion_id: entry(1).deletion_id.toUpperCase() }),
      ),
    ).toBeNull();
    // Extra fields are dropped, never carried.
    expect(
      parseErasureLogEntry(JSON.stringify({ ...entry(1), email: 'a@example.invalid' })),
    ).toEqual(entry(1));
  });

  test('the target is the backups bucket with the backups token; missing settings are named', () => {
    expect(erasureLogTarget({ APP_ENV: 'staging' })).toEqual({
      ok: false,
      missing: [
        'R2_BUCKET_BACKUPS',
        'R2_ACCOUNT_ID',
        'R2_BACKUPS_ACCESS_KEY_ID',
        'R2_BACKUPS_SECRET_ACCESS_KEY',
      ],
    });
    expect(
      erasureLogTarget({
        APP_ENV: 'staging',
        R2_ACCOUNT_ID: 'acct',
        R2_BUCKET_BACKUPS: 'staging-backups',
        R2_BACKUPS_ACCESS_KEY_ID: 'id',
        R2_BACKUPS_SECRET_ACCESS_KEY: 'secret',
      }),
    ).toEqual({
      ok: true,
      target: {
        endpoint: 'https://acct.r2.cloudflarestorage.com',
        credentials: { accessKeyId: 'id', secretAccessKey: 'secret', region: 'auto' },
        bucket: 'staging-backups',
      },
    });
  });

  test('P-1064: an entry is signed with the key; the signature is checked in constant time', () => {
    const key = 'c'.repeat(40);
    const entry = {
      deletion_id: '0190a000-0000-7000-8000-000000000001',
      user_id: '0190a000-0000-7000-8000-000000000002',
      executed_at: '2026-12-26T03:00:00.000Z',
    };
    const signed = { ...entry, mac: entryMac(entry, key) };
    expect(entrySignature(signed, key)).toBe('valid');
    expect(entrySignature(entry, key)).toBe('absent');
    expect(
      entrySignature({ ...signed, user_id: '0190a000-0000-7000-8000-000000000003' }, key),
    ).toBe('invalid');
    expect(entrySignature(signed, `${key}x`)).toBe('invalid');
    // The parser keeps a well-formed signature and refuses a malformed one.
    expect(parseErasureLogEntry(JSON.stringify(signed))).toEqual(signed);
    expect(parseErasureLogEntry(JSON.stringify({ ...entry, mac: 'zz' }))).toBeNull();
  });
});
