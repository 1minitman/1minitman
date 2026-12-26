import { createHmac, timingSafeEqual } from 'node:crypto';
import { getObjectText, listObjects, putObject, type ObjectTarget } from '@1minitman/storage';
import { bucketName } from '../config/buckets';
import { loadEnv, type WorkerEnv } from '../config/env';

// The erasure log (P-1060, TRX-836; 1MM-DB-06 §10.2): one small object per executed erasure, kept
// outside the database in the `backups` bucket, so a restore from a backup taken before an erasure
// can apply it again (replay.ts). An entry holds ids and the time only, never member data.

export const ERASURE_LOG_PREFIX = 'erasure-log/';

export interface ErasureLogEntry {
  deletion_id: string;
  user_id: string;
  /** ISO 8601, UTC. */
  executed_at: string;
  /**
   * P-1064 (TRX-840): HMAC-SHA256 of the three fields (`entryMac`), hex, with
   * `ERASURE_LOG_HMAC_KEY`. Written whenever the key is set; the replay refuses an entry without a
   * valid one once the key is set, so an entry written by anyone holding only the bucket token
   * cannot name a member.
   */
  mac?: string;
}

/** Whether an entry's signature holds under the key: none, a valid one, or a wrong one. */
export type EntrySignature = 'valid' | 'invalid' | 'absent';

export type ErasureLogStorage =
  | {
      ok: true;
      target: ObjectTarget;
      hmacKey?: string;
      /** During a key rotation: the replaced key, still accepted by the replay (never used to sign). */
      hmacPreviousKey?: string;
    }
  | { ok: false; missing: string[] };

/** The bytes an entry's signature covers: the three fields, in order, `|`-joined. */
const signedText = (entry: ErasureLogEntry) =>
  `${entry.deletion_id}|${entry.user_id}|${entry.executed_at}`;

/** An entry's signature under the key (hex HMAC-SHA256). */
export const entryMac = (entry: ErasureLogEntry, key: string): string =>
  createHmac('sha256', key).update(signedText(entry), 'utf8').digest('hex');

/** Checks an entry's signature in constant time. */
export const entrySignature = (entry: ErasureLogEntry, key: string): EntrySignature => {
  if (entry.mac === undefined) return 'absent';
  const expected = Buffer.from(entryMac(entry, key), 'hex');
  const given = Buffer.from(entry.mac, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected) ? 'valid' : 'invalid';
};

const UUID_LENGTH = 36;
const HEX = '0123456789abcdef';

/** A lower-case UUID in its 8-4-4-4-12 form. Character checks only: no regular expression. */
const isUuid = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length !== UUID_LENGTH) return false;
  for (let i = 0; i < UUID_LENGTH; i += 1) {
    const char = value[i]!;
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      if (char !== '-') return false;
    } else if (!HEX.includes(char)) return false;
  }
  return true;
};

const isInstant = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length >= 20 &&
  value.length <= 40 &&
  !Number.isNaN(new Date(value).getTime());

/** 64 lower-case hex characters (an HMAC-SHA256). Character checks only. */
const isHex64 = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length !== 64) return false;
  for (const char of value) if (!HEX.includes(char)) return false;
  return true;
};

/** The entry's object key: `erasure-log/<executed_at ISO>_<deletion_id>.json`. */
export const erasureLogKey = (entry: ErasureLogEntry) =>
  `${ERASURE_LOG_PREFIX}${entry.executed_at}_${entry.deletion_id}.json`;

/** An entry from an object's text, or null when it is not a valid entry. */
export const parseErasureLogEntry = (text: string): ErasureLogEntry | null => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { deletion_id, user_id, executed_at, mac } = value as Record<string, unknown>;
  if (!isUuid(deletion_id) || !isUuid(user_id) || !isInstant(executed_at)) return null;
  if (mac !== undefined && !isHex64(mac)) return null;
  return {
    deletion_id,
    user_id,
    executed_at,
    ...(typeof mac === 'string' ? { mac } : {}),
  };
};

/** Stores one entry. Writing the same entry again replaces it with the same bytes. */
export const writeErasureLogEntry = async (
  target: ObjectTarget,
  entry: ErasureLogEntry,
  signal?: AbortSignal,
  /** P-1064: signs the entry when set (`ERASURE_LOG_HMAC_KEY`). */
  hmacKey?: string,
): Promise<string> => {
  const body = JSON.stringify({
    deletion_id: entry.deletion_id,
    user_id: entry.user_id,
    executed_at: entry.executed_at,
    ...(hmacKey ? { mac: entryMac(entry, hmacKey) } : {}),
  });
  const bytes = new TextEncoder().encode(body);
  const key = erasureLogKey(entry);
  await putObject(
    target,
    key,
    {
      file: new Blob([bytes], { type: 'application/json' }),
      sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
      contentType: 'application/json',
    },
    signal ? { signal } : {},
  );
  return key;
};

/**
 * Every entry of the log, oldest key first. An object whose key or text is not a valid entry is
 * skipped and counted in `malformed` (never thrown, so one bad object cannot stop a replay).
 */
export const listErasureLog = async (
  target: ObjectTarget,
  signal?: AbortSignal,
): Promise<{ entries: ErasureLogEntry[]; malformed: number }> => {
  const options = signal ? { signal } : {};
  const entries: ErasureLogEntry[] = [];
  let malformed = 0;
  let token: string | null = null;
  do {
    const page = await listObjects(
      target,
      token
        ? { prefix: ERASURE_LOG_PREFIX, continuationToken: token }
        : { prefix: ERASURE_LOG_PREFIX },
      options,
    );
    for (const { key } of page.objects) {
      if (!key.endsWith('.json')) {
        malformed += 1;
        continue;
      }
      const text = await getObjectText(target, key, options);
      const entry = text === null ? null : parseErasureLogEntry(text);
      if (entry === null || erasureLogKey(entry) !== key) {
        malformed += 1;
        continue;
      }
      entries.push(entry);
    }
    token = page.nextToken;
  } while (token);
  return { entries, malformed };
};

type LogEnv = Partial<
  Pick<
    WorkerEnv,
    | 'APP_ENV'
    | 'R2_ACCOUNT_ID'
    | 'R2_ENDPOINT'
    | 'R2_BUCKET_BACKUPS'
    | 'R2_BACKUPS_ACCESS_KEY_ID'
    | 'R2_BACKUPS_SECRET_ACCESS_KEY'
    | 'ERASURE_LOG_HMAC_KEY'
    | 'ERASURE_LOG_HMAC_KEY_PREVIOUS'
  >
>;

/**
 * The log's place: the `backups` bucket with the backups token, as `backups.dump` builds it
 * (backups/settings.ts), or the names (never the values) of the settings that are missing.
 */
export const erasureLogTarget = (env: LogEnv): ErasureLogStorage => {
  const bucket = bucketName(env.APP_ENV, env.R2_BUCKET_BACKUPS, 'backups');
  const required = {
    R2_BUCKET_BACKUPS: bucket,
    R2_ACCOUNT_ID: env.R2_ENDPOINT ? 'set' : env.R2_ACCOUNT_ID,
    R2_BACKUPS_ACCESS_KEY_ID: env.R2_BACKUPS_ACCESS_KEY_ID,
    R2_BACKUPS_SECRET_ACCESS_KEY: env.R2_BACKUPS_SECRET_ACCESS_KEY,
  };
  const missing = Object.entries(required)
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) return { ok: false, missing };
  return {
    ok: true,
    target: {
      endpoint: env.R2_ENDPOINT ?? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      // R2 signs with region `auto`.
      credentials: {
        accessKeyId: env.R2_BACKUPS_ACCESS_KEY_ID!,
        secretAccessKey: env.R2_BACKUPS_SECRET_ACCESS_KEY!,
        region: 'auto',
      },
      bucket: bucket!,
    },
    ...(env.ERASURE_LOG_HMAC_KEY ? { hmacKey: env.ERASURE_LOG_HMAC_KEY } : {}),
    ...(env.ERASURE_LOG_HMAC_KEY_PREVIOUS
      ? { hmacPreviousKey: env.ERASURE_LOG_HMAC_KEY_PREVIOUS }
      : {}),
  };
};

/** The same from the process environment, read when a job or the CLI runs. */
export const erasureLogFromProcess = (
  source: Record<string, string | undefined> = process.env,
): ErasureLogStorage => erasureLogTarget(loadEnv(source));
