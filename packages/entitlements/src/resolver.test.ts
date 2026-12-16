import { describe, expect, test } from 'bun:test';
import {
  createEntitlementResolver,
  ENTITLEMENT_CACHE_SECONDS,
  ENTITLEMENT_KEYS,
  entitlementCacheKey,
  EntitlementShapeError,
  parseEntitlementSet,
  parseMemberEntitlements,
  type EntitlementSet,
  type MemberEntitlements,
} from './index';

const fullSet = (): Record<string, unknown> => {
  const set: Record<string, unknown> = Object.fromEntries(
    ENTITLEMENT_KEYS.map((key) => [key, false]),
  );
  for (const key of [
    'discovery.international_countries',
    'direct_specs.per_week',
    'spotlight.turns_per_week',
    'groups.own_max',
    'media.photos_max',
    'media.clips_max',
  ]) {
    set[key] = 3;
  }
  set['discovery.specs_per_day'] = 25;
  set['chat.open_conversations'] = null;
  return set;
};

const record = (): MemberEntitlements => ({
  role: 'BASIC',
  plan: 'free',
  isVerified: false,
  isRestricted: false,
  entitlements: fullSet() as EntitlementSet,
});

describe('parseEntitlementSet', () => {
  test('accepts the 25 keys with their types; null only where unlimited is allowed', () => {
    expect(parseEntitlementSet(fullSet())['chat.open_conversations']).toBeNull();
  });
  test('refuses a wrong shape, an unknown key, a missing key and a wrong type', () => {
    expect(() => parseEntitlementSet(null)).toThrow(EntitlementShapeError);
    expect(() => parseEntitlementSet([])).toThrow('not an object');
    expect(() => parseEntitlementSet({ ...fullSet(), 'x.y': true })).toThrow('unknown');
    const missing = fullSet();
    delete missing['chat.full'];
    expect(() => parseEntitlementSet(missing)).toThrow('missing entitlement chat.full');
    expect(() => parseEntitlementSet({ ...fullSet(), 'chat.full': 1 })).toThrow('is not bool');
    expect(() => parseEntitlementSet({ ...fullSet(), 'media.photos_max': null })).toThrow(
      'is not int',
    );
    expect(() => parseEntitlementSet({ ...fullSet(), 'discovery.specs_per_day': 1.5 })).toThrow(
      'is not int_or_unlimited',
    );
  });

  test('an int entitlement refuses a fraction', () => {
    expect(() => parseEntitlementSet({ ...fullSet(), 'media.photos_max': 2.5 })).toThrow(
      'is not int',
    );
  });
});

describe('parseMemberEntitlements', () => {
  test('a whole record, or a refusal of a bad role, plan or flag', () => {
    expect(parseMemberEntitlements(record()).role).toBe('BASIC');
    expect(() => parseMemberEntitlements({ ...record(), role: 'ROOT' })).toThrow('unknown role');
    expect(() => parseMemberEntitlements({ ...record(), plan: 'black' })).toThrow('unknown plan');
    expect(() => parseMemberEntitlements({ ...record(), isRestricted: 'no' })).toThrow('flags');
    expect(() => parseMemberEntitlements(undefined)).toThrow('unknown role');
  });
});

/** The matrix version kept with a cached record (rule 18), never part of the answer. */
const cachedVersion = (values: Map<string, string>) =>
  (
    JSON.parse(values.get(entitlementCacheKey('0190f0aa-0000-7000-8000-000000000001'))!) as {
      matrixVersion?: number;
    }
  ).matrixVersion;

describe('createEntitlementResolver', () => {
  const memberId = '0190f0aa-0000-7000-8000-000000000001';
  const store = () => {
    const values = new Map<string, string>();
    const sets: [string, number][] = [];
    return {
      values,
      sets,
      cache: {
        get: (key: string) => Promise.resolve(values.get(key) ?? null),
        set: (key: string, value: string, seconds: number) => {
          values.set(key, value);
          sets.push([key, seconds]);
          return Promise.resolve();
        },
      },
    };
  };

  test('reads the source once, then the cache for 10 minutes', async () => {
    let loads = 0;
    const { cache, sets } = store();
    const resolver = createEntitlementResolver({
      source: { load: () => ((loads += 1), Promise.resolve(record())) },
      cache,
    });
    expect(await resolver.resolve(memberId)).toEqual(record());
    expect(await resolver.resolve(memberId)).toEqual(record());
    expect(loads).toBe(1);
    expect(sets).toEqual([[entitlementCacheKey(memberId), ENTITLEMENT_CACHE_SECONDS]]);
    expect(entitlementCacheKey(memberId)).toBe(`ent:${memberId}`);
  });

  test('a failing or corrupt cache falls back to the source and is reported', async () => {
    const errors: string[] = [];
    const resolver = createEntitlementResolver({
      source: { load: () => Promise.resolve(record()) },
      cache: {
        get: () => Promise.reject(new Error('down')),
        set: () => Promise.reject(new Error('down')),
      },
      onCacheError: (operation) => errors.push(operation),
    });
    expect(await resolver.resolve(memberId)).toEqual(record());
    expect(errors).toEqual(['get', 'set']);

    const corrupt = store();
    corrupt.values.set(entitlementCacheKey(memberId), '{"role":"ROOT"}');
    const seen: string[] = [];
    const again = createEntitlementResolver({
      source: { load: () => Promise.resolve(record()) },
      cache: corrupt.cache,
      onCacheError: (operation) => seen.push(operation),
    });
    expect((await again.resolve(memberId))?.role).toBe('BASIC');
    expect(seen).toEqual(['get']);
  });

  test('no member: null, nothing cached; without a cache the source answers', async () => {
    const { cache, sets } = store();
    const none = createEntitlementResolver({
      source: { load: () => Promise.resolve(null) },
      cache,
    });
    expect(await none.resolve(memberId)).toBeNull();
    expect(sets).toEqual([]);
    const bare = createEntitlementResolver({ source: { load: () => Promise.resolve(record()) } });
    expect(await bare.resolve(memberId)).toEqual(record());
  });

  test('rule 18: a record cached under another matrix version is reloaded on the next request', async () => {
    let version = 7;
    let loads = 0;
    const { cache, values } = store();
    const resolver = createEntitlementResolver({
      source: {
        load: () => {
          loads += 1;
          return Promise.resolve({
            ...record(),
            plan: loads > 1 ? 'premium' : 'free',
            matrixVersion: version,
          });
        },
        matrixVersion: () => Promise.resolve(version),
      },
      cache,
    });
    expect((await resolver.resolve(memberId))?.plan).toBe('free');
    // The version travels in the cache only, never in the answer.
    expect(cachedVersion(values)).toBe(7);
    expect(await resolver.resolve(memberId)).toEqual(record());
    expect(loads).toBe(1);
    version = 8;
    const next = await resolver.resolve(memberId);
    expect(next).toEqual({ ...record(), plan: 'premium' });
    expect(loads).toBe(2);
    expect(cachedVersion(values)).toBe(8);
  });

  test('rule 18: a cached record with no version is reloaded once the source has one', async () => {
    let loads = 0;
    const { cache, values } = store();
    values.set(entitlementCacheKey(memberId), JSON.stringify(record()));
    const resolver = createEntitlementResolver({
      source: {
        load: () => ((loads += 1), Promise.resolve({ ...record(), matrixVersion: 1 })),
        matrixVersion: () => Promise.resolve(1),
      },
      cache,
    });
    expect(await resolver.resolve(memberId)).toEqual(record());
    expect(loads).toBe(1);
  });

  test('a failing version read falls back to the source and is reported', async () => {
    const seen: string[] = [];
    const { cache, values } = store();
    values.set(entitlementCacheKey(memberId), JSON.stringify({ ...record(), matrixVersion: 1 }));
    const resolver = createEntitlementResolver({
      source: {
        load: () => Promise.resolve({ ...record(), isRestricted: true }),
        matrixVersion: () => Promise.reject(new Error('db down')),
      },
      cache,
      onCacheError: (operation) => seen.push(operation),
    });
    expect((await resolver.resolve(memberId))?.isRestricted).toBe(true);
    expect(seen).toEqual(['get']);
  });
});
