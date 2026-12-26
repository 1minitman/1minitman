import { describe, expect, test } from 'bun:test';
import {
  HELP_ARTICLE_SLUG,
  INTERNATIONAL_COUNTRY,
  UNDO_PREFIX,
  restoreSharedRows,
  seedHelpArticle,
  seedInternational,
} from './dev-fixtures-states';
import type { LocalConnections } from './local-tools';

// P-0997: the shared-row seeds and their undo records, on a stand-in owner login and Redis (the
// real rows are read by the API suites at the same time, so they are not written here).

interface Query {
  text: string;
  values: unknown[];
}

const fake = (answers: {
  country?: () => { allows: boolean; launch: boolean };
  inserted?: boolean;
}) => {
  const queries: Query[] = [];
  const store = new Map<string, string>();
  const owner = (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (text.startsWith('SELECT allows_international')) {
      return Promise.resolve(answers.country ? [answers.country()] : []);
    }
    if (text.startsWith('INSERT INTO help_articles')) {
      return Promise.resolve(answers.inserted ? [{ id: 'article' }] : []);
    }
    return Promise.resolve([]);
  };
  const redis = {
    send: async (command: string, args: string[]) => {
      const [key, value, flag] = args;
      if (command !== 'SET') throw new Error(`unexpected ${command}`);
      if (flag === 'NX' && store.has(key!)) return null;
      store.set(key!, value!);
      return 'OK';
    },
    get: async (key: string) => store.get(key) ?? null,
    del: async (key: string) => (store.delete(key) ? 1 : 0),
  };
  const local = { owner, redis } as unknown as LocalConnections;
  return { local, queries, store };
};

describe('shared rows: undo records and their restore (P-0997)', () => {
  test("a second seed keeps the first seed's record: the value from before the tool", async () => {
    let call = 0;
    const { local, store } = fake({
      country: () =>
        call++ === 0 ? { allows: false, launch: false } : { allows: true, launch: true },
    });
    await seedInternational(local);
    await seedInternational(local);
    expect(JSON.parse(store.get(`${UNDO_PREFIX}international`)!)).toEqual({
      allows: false,
      launch: false,
    });
  });

  test('restore puts back the config, the country and deletes the article it made, then forgets them', async () => {
    const { local, queries, store } = fake({
      country: () => ({ allows: false, launch: true }),
      inserted: true,
    });
    store.set(
      `${UNDO_PREFIX}spotlight`,
      JSON.stringify({ 'spotlight.peak_window': 'null', 'spotlight.turn_minutes': '45' }),
    );
    await seedInternational(local);
    await seedHelpArticle(local);
    queries.length = 0;

    expect(await restoreSharedRows(local)).toEqual(['spotlight config', 'GH', 'help article']);
    const writes = queries.map((q) => [q.text.split(' ').slice(0, 3).join(' '), q.values]);
    expect(writes).toEqual([
      ['UPDATE remote_config SET', ['null', 'spotlight.peak_window']],
      ['UPDATE remote_config SET', ['45', 'spotlight.turn_minutes']],
      ['UPDATE countries SET', [false, true, INTERNATIONAL_COUNTRY]],
      ['DELETE FROM help_articles', [HELP_ARTICLE_SLUG]],
    ]);
    expect([...store.keys()]).toEqual([]);
    // Nothing left to restore: a second clean-up writes nothing.
    queries.length = 0;
    expect(await restoreSharedRows(local)).toEqual([]);
    expect(queries).toEqual([]);
  });

  test('an article that was already there is not recorded, so the clean-up never deletes it', async () => {
    const { local, queries, store } = fake({ inserted: false });
    await seedHelpArticle(local);
    expect(store.size).toBe(0);
    queries.length = 0;
    expect(await restoreSharedRows(local)).toEqual([]);
    expect(queries.filter((q) => q.text.startsWith('DELETE'))).toEqual([]);
  });
});
