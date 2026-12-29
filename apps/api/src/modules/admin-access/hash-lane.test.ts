import { describe, expect, test } from 'bun:test';

/**
 * P-1151 (TRX-925): admins hash and check on the admin lane, which keeps a permit of its own, so a
 * flood of member sign-ins never locks the console out. Every call in this module names it.
 */
describe('admin password work uses the admin lane', () => {
  test('every hashPassword and verifyPassword call in admin-access passes the admin lane', async () => {
    const module = new URL('./', import.meta.url).pathname;
    const calls: string[] = [];
    const offLane: string[] = [];
    for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: module })) {
      if (file.endsWith('.test.ts')) continue;
      const text = await Bun.file(module + file).text();
      // A call's arguments hold no parentheses here; a nested call would be read as off-lane.
      for (const match of text.matchAll(/\b(?:hashPassword|verifyPassword)\(([^()]*)\)/g)) {
        calls.push(`${file}: ${match[0]}`);
        if (!/,\s*'admin'\s*,?\s*$/.test(match[1] ?? '')) offLane.push(`${file}: ${match[0]}`);
      }
    }
    expect(offLane).toEqual([]);
    // The scan reads what it guards: sign-in's check and rehash, own-account's check and hash.
    expect(calls.length).toBeGreaterThanOrEqual(4);
  });
});
