import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { searchKey, useCursorStack, usePageCursor } from './cursor-stack';

// P-1238 (TRX-1012; coordinator, 29 Dec 2026): a list's cursors belong to the search they were
// read for, and start again from the first page, in the same render, when that search changes.

/** The hook under test, with every value it returned, render by render. */
const stack = (initial: unknown) => {
  const seen: string[][] = [];
  const hook = renderHook(
    ({ search }: { search: unknown }) => {
      const answer = useCursorStack(search);
      seen.push(answer[0]);
      return answer;
    },
    { initialProps: { search: initial } },
  );
  return { ...hook, seen };
};

describe('useCursorStack (P-1238)', () => {
  it('starts on the first page; push and pop move along the stack', () => {
    const { result } = stack({ status: 'open' });
    expect(result.current[0]).toEqual([]);
    act(() => result.current[1]((list) => [...list, 'c1']));
    act(() => result.current[1]((list) => [...list, 'c2']));
    expect(result.current[0]).toEqual(['c1', 'c2']);
    act(() => result.current[1]((list) => list.slice(0, -1)));
    expect(result.current[0]).toEqual(['c1']);
    act(() => result.current[1]([]));
    expect(result.current[0]).toEqual([]);
  });

  it('a search that differs by value empties the stack', () => {
    const { result, rerender } = stack({ tab: 'media' });
    act(() => result.current[1](['c1', 'c2']));
    rerender({ search: { tab: 'prompts' } });
    expect(result.current[0]).toEqual([]);
    // Paging goes on from there, under the new search.
    act(() => result.current[1]((list) => [...list, 'p1']));
    expect(result.current[0]).toEqual(['p1']);
    // A key that appears or goes is a change too.
    rerender({ search: { tab: 'prompts', label: 'nudity' } });
    expect(result.current[0]).toEqual([]);
  });

  it('a new object with the same values (in any key order) keeps the stack', () => {
    const { result, rerender } = stack({ status: 'open', sort: 'created_at:desc' });
    act(() => result.current[1](['c1']));
    rerender({ search: { sort: 'created_at:desc', status: 'open' } });
    expect(result.current[0]).toEqual(['c1']);
    // `undefined` is no parameter at all, as in the URL.
    rerender({ search: { sort: 'created_at:desc', status: 'open', label: undefined } });
    expect(result.current[0]).toEqual(['c1']);
    // The setter keeps its identity, so it is safe in an effect's dependencies.
    const set = result.current[1];
    rerender({ search: { status: 'closed' } });
    expect(result.current[1]).toBe(set);
  });

  it('the reset is in the render that sees the new search, never one later', () => {
    const { result, rerender, seen } = stack({ tab: 'media' });
    act(() => result.current[1](['c1']));
    const before = seen.length;
    rerender({ search: { tab: 'prompts' } });
    const after = seen.slice(before);
    // Every render with the new search, the first included, gave the first page: no request was
    // ever built from the new search and the old cursor.
    expect(after.length).toBeGreaterThan(0);
    for (const cursors of after) expect(cursors).toEqual([]);
  });

  it('keys on anything the query is read with: a path parameter, a number, a plain string', () => {
    const { result, rerender } = stack({ groupId: 'g1', role: 'all' });
    act(() => result.current[1](['c1']));
    rerender({ search: { groupId: 'g2', role: 'all' } });
    expect(result.current[0]).toEqual([]);
    const user = stack('u1');
    act(() => user.result.current[1](['c1']));
    user.rerender({ search: 'u1' });
    expect(user.result.current[0]).toEqual(['c1']);
    user.rerender({ search: 'u2' });
    expect(user.result.current[0]).toEqual([]);
  });
});

describe('usePageCursor (P-1238)', () => {
  it('holds one cursor and drops it, in the same render, when the search changes', () => {
    const seen: (string | undefined)[] = [];
    const { result, rerender } = renderHook(
      ({ search }: { search: unknown }) => {
        const answer = usePageCursor(search);
        seen.push(answer[0]);
        return answer;
      },
      { initialProps: { search: { range: '24h' } as unknown } },
    );
    expect(result.current[0]).toBeUndefined();
    act(() => result.current[1]('n1'));
    expect(result.current[0]).toBe('n1');
    rerender({ search: { range: '24h' } });
    expect(result.current[0]).toBe('n1');
    const before = seen.length;
    rerender({ search: { range: '7d' } });
    for (const cursor of seen.slice(before)) expect(cursor).toBeUndefined();
    act(() => result.current[1]('n2'));
    act(() => result.current[1](undefined));
    expect(result.current[0]).toBeUndefined();
  });
});

describe('searchKey', () => {
  it('is the same text for the same values, whatever the key order; nested objects too', () => {
    expect(searchKey({ a: 1, b: { d: 2, c: 3 } })).toBe(searchKey({ b: { c: 3, d: 2 }, a: 1 }));
    expect(searchKey({ a: 1 })).not.toBe(searchKey({ a: '1' }));
    expect(searchKey({ a: [2, 1] })).not.toBe(searchKey({ a: [1, 2] }));
    expect(searchKey(undefined)).toBe('');
    expect(searchKey(null)).toBe('null');
  });
});

// The guard: a list keeps its cursors in these hooks, so a new list gets the reset for free.
// Plain string checks (no regular expression), as route-search.test.ts does.

const SRC = join(__dirname, '..');

const sources = (dir = SRC, base = ''): [string, string][] =>
  readdirSync(join(dir), { withFileTypes: true }).flatMap((entry) => {
    const path = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sources(join(dir, entry.name), path);
    return (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) &&
      !entry.name.includes('.test.')
      ? [[path, readFileSync(join(dir, entry.name), 'utf8')] as [string, string]]
      : [];
  });

/**
 * Lists whose query is read with nothing but the cursor, so no search, parameter or filter can
 * change under it; each with the read that shows it. (Their pages may read a search, for a dialog
 * or a tab, but the list's query never takes it.)
 */
const INPUTLESS: Record<string, string> = {
  'routes/platform.maintenance.tsx': 'useQuery(maintenanceQuery(cursor))',
  'routes/platform.markets.tsx': 'useQuery(citiesQuery(cursor))',
  'routes/platform.remote-config.tsx': 'useQuery(remoteKeysQuery(cursor))',
  'routes/revenue.reconciliation.index.tsx': '...reconciliationListQuery(cursor)',
};

describe('cursor guard (P-1238)', () => {
  it('no list holds its cursors in plain useState, except lists with no other input', () => {
    const plain = sources()
      .filter(
        ([, text]) =>
          text.includes('const [cursors, setCursors] = useState') ||
          text.includes('const [cursor, setCursor] = useState'),
      )
      .map(([path]) => path);
    expect(plain.sort()).toEqual(Object.keys(INPUTLESS).sort());
    for (const [path, text] of sources().filter(([path]) => path in INPUTLESS)) {
      // Were one of them to read its list with anything else, it would need the hook.
      expect({ path, cursorOnly: text.includes(INPUTLESS[path]!) }).toEqual({
        path,
        cursorOnly: true,
      });
    }
    // The guard is only worth something while there are lists that use the hooks.
    const hooked = sources().filter(
      ([, text]) => text.includes('useCursorStack(') || text.includes('usePageCursor('),
    );
    expect(hooked.length).toBeGreaterThan(20);
  });
});
