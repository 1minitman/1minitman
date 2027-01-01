// P-1413 (TRX-1188): a test-only guard against JSON stored as a JSON string.
//
// postgres.js sends a json/jsonb parameter through JSON.stringify. A raw `postgres()` client (a
// test's `owner`, `owner.begin`'s `tx`) therefore turns `${JSON.stringify(x)}::jsonb`, or a value
// read back as `value::text`, into a JSON *string*: the fixture quietly holds "{…}" or "null"
// instead of the object (P-1410 found one). Clients wrapped by drizzle (everything createDatabase
// makes) are not affected: drizzle replaces these two serializers with pass-through, so product
// code sends JSON text and it is stored as JSON.
//
// Loaded by the API, worker and db test preloads before any client is made. It replaces the
// library's default json/jsonb serializer with one that throws when handed a string that is
// already JSON text, and otherwise serialises as before. Fix a throw at the source: pass the
// object itself, or cast through text (`${text}::text::jsonb`).
import { dirname, join } from 'node:path';

const JSON_OIDS = [114, 3802] as const;

export class JsonTextParameterError extends Error {
  constructor(sample: string) {
    super(
      `A json/jsonb parameter on a raw postgres() client is a string that is already JSON (${sample}). ` +
        'postgres.js would store it as a JSON string. Pass the value itself, or cast through text ' +
        '(`${text}::text::jsonb`). P-1413.',
    );
    this.name = 'JsonTextParameterError';
  }
}

const isJsonText = (value: string): boolean => {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
};

/** The serializer the guard installs: JSON.stringify, except for a string that is JSON already. */
export const guardedJsonSerializer = (value: unknown): string => {
  if (typeof value === 'string' && isJsonText(value)) {
    throw new JsonTextParameterError(JSON.stringify(value.slice(0, 40)));
  }
  return JSON.stringify(value);
};

/**
 * Installs the guard on postgres.js's default serializers, which every client made afterwards
 * copies. `fromDir` is the test package's directory: `postgres` is resolved from there, as that
 * package's tests import it. Throws if the guard would not reach a new client (the library's
 * layout changed, or another copy of it is loaded).
 */
export const installJsonbSerializerGuard = async (fromDir: string): Promise<void> => {
  const entry = Bun.resolveSync('postgres', fromDir);
  const library = (await import(join(dirname(entry), 'types.js'))) as {
    serializers?: Record<number, (value: unknown) => unknown>;
  };
  if (!library.serializers) {
    throw new Error(`jsonb serializer guard: no serializers table next to ${entry}`);
  }
  for (const oid of JSON_OIDS) library.serializers[oid] = guardedJsonSerializer;
  // Proof it reaches a new client of that same copy (no connection is made until a query runs).
  const make = ((await import(entry)) as { default: (url: string, options: object) => Probe })
    .default;
  const probe = make('postgres://guard@localhost:1/guard', { max: 1 });
  const installed = JSON_OIDS.every(
    (oid) => probe.options.serializers[oid] === guardedJsonSerializer,
  );
  await probe.end({ timeout: 0 });
  if (!installed) {
    throw new Error(`jsonb serializer guard: a new client of ${entry} does not get it`);
  }
};

type Probe = {
  options: { serializers: Record<number, unknown> };
  end: (options: { timeout: number }) => Promise<void>;
};
