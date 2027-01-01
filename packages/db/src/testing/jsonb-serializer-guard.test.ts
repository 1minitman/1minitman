import { afterAll, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { createDatabase } from '../client';
import { databaseReady } from '../test-env';
import { guardedJsonSerializer, JsonTextParameterError } from './jsonb-serializer-guard';

// P-1413 (TRX-1188): JSON sent for a json/jsonb parameter is stored as JSON, never as a JSON string.
// Product code goes through createDatabase, whose clients drizzle gives pass-through json/jsonb
// serializers, so it sends JSON text; the first block proves that stays true (a drizzle upgrade
// that dropped it would silently store every such value as a string). Raw postgres() clients,
// which tests use for fixtures, JSON-encode instead; the preload's guard makes JSON text there
// throw. Nothing is written: each query only reads back what it would store.

describe('the guard serializer', () => {
  test('JSON text is refused: objects, lists, numbers, null, true, quoted strings', () => {
    for (const text of ['{"a":1}', '[1,2]', '10', 'null', 'true', '"Africa/Lagos"', ' {"a":1}']) {
      expect(() => guardedJsonSerializer(text)).toThrow(JsonTextParameterError);
    }
  });

  test('anything else is serialised as postgres.js would', () => {
    expect(guardedJsonSerializer({ a: 1 })).toBe('{"a":1}');
    expect(guardedJsonSerializer([1, 2])).toBe('[1,2]');
    expect(guardedJsonSerializer(10)).toBe('10');
    expect(guardedJsonSerializer(null)).toBe('null');
    expect(guardedJsonSerializer('Africa/Lagos')).toBe('"Africa/Lagos"');
  });
});

const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);

describe.skipIf(!ready)('json/jsonb parameters on PostgreSQL', () => {
  const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
  const database = createDatabase({
    url: urls.owner ?? '',
    surface: 'worker',
    appEnv: 'local',
    max: 1,
  });
  const text = JSON.stringify({ a: 1, list: [1, 2] });

  afterAll(async () => {
    await owner.end();
    await database.close();
  });

  test('createDatabase: JSON text is stored as JSON through db.execute, the sql tag and a transaction', async () => {
    const [viaDrizzle] = await database.db.execute<{ kind: string }>(
      sql`SELECT jsonb_typeof(${text}::jsonb) AS kind`,
    );
    const [viaTag] = await database.sql<{ kind: string }[]>`
      SELECT jsonb_typeof(${text}::jsonb) AS kind`;
    const viaTx = await database.sql.begin(
      (tx) => tx<{ kind: string }[]>`SELECT jsonb_typeof(${text}::jsonb) AS kind`,
    );
    expect([viaDrizzle?.kind, viaTag?.kind, viaTx[0]?.kind]).toEqual([
      'object',
      'object',
      'object',
    ]);
  });

  test('a raw client: JSON text throws (the guard); through text, or as an object, it is JSON', async () => {
    await expect(owner`SELECT jsonb_typeof(${text}::jsonb) AS kind`).rejects.toThrow(
      JsonTextParameterError,
    );
    const [throughText] = await owner<{ kind: string }[]>`
      SELECT jsonb_typeof(${text}::text::jsonb) AS kind`;
    const [asObject] = await owner<{ kind: string }[]>`
      SELECT jsonb_typeof(${owner.json({ a: 1 })}::jsonb) AS kind`;
    expect([throughText?.kind, asObject?.kind]).toEqual(['object', 'object']);
  });
});
