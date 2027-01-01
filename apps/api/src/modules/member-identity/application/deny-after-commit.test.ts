import { describe, expect, test } from 'bun:test';
import { DENY_ATTEMPTS, denyAfterCommit } from './deny-after-commit';

const logger = () => {
  const lines: string[] = [];
  return { lines, error: (message: string) => void lines.push(message) };
};

describe('denyAfterCommit (P-1395)', () => {
  test('writes once when the deny list answers', async () => {
    const log = logger();
    const calls: string[][] = [];
    const done = await denyAfterCommit(
      (ids) => (calls.push(ids), Promise.resolve()),
      ['a', 'b'],
      log,
      'sign-out',
    );
    expect({ done, calls, lines: log.lines }).toEqual({
      done: true,
      calls: [['a', 'b']],
      lines: [],
    });
  });

  test('retries a failure and stops at the first success', async () => {
    let tries = 0;
    const done = await denyAfterCommit(
      () => ((tries += 1), tries < 2 ? Promise.reject(new Error('blip')) : Promise.resolve()),
      ['a'],
      logger(),
      'sign-out',
    );
    expect({ done, tries }).toEqual({ done: true, tries: 2 });
  });

  test('after every attempt fails it logs and resolves: the database revoke already refuses', async () => {
    const log = logger();
    let tries = 0;
    const done = await denyAfterCommit(
      () => ((tries += 1), Promise.reject(new Error('redis down'))),
      ['a'],
      log,
      'a password reset',
    );
    expect({ done, tries, lines: log.lines }).toEqual({
      done: false,
      tries: DENY_ATTEMPTS,
      lines: [
        'session deny list not written after a password reset; the database revoke refuses them',
      ],
    });
  });

  test('nothing to deny: no call', async () => {
    let tries = 0;
    expect(
      await denyAfterCommit(() => ((tries += 1), Promise.resolve()), [], logger(), 'not_me'),
    ).toBe(true);
    expect(tries).toBe(0);
  });
});
