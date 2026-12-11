import { describe, expect, test } from 'bun:test';
import { PASSWORD_STEP_FLOOR_MS } from './application/sign-in';

/**
 * Rule 8 (MOD-01): every password-step answer waits the same floor, so an unknown e-mail and a
 * wrong password take as long. `passwordFloorMs` lowers it for suites that do not test rule 8;
 * these checks keep it a test-only option. The floor itself is timed through the real wiring in
 * `sign-in.test.ts`, which builds the access without the option for its rule-8 and rule-10 tests.
 */
describe('the rule-8 password floor stays 600 ms outside tests', () => {
  test('the default floor is 600 ms', () => {
    expect(PASSWORD_STEP_FLOOR_MS).toBe(600);
  });

  test('no source outside the sign-in service and its wiring names passwordFloorMs', async () => {
    const src = new URL('../../', import.meta.url).pathname;
    const allowed = new Set([
      'modules/admin-access/application/sign-in.ts',
      'modules/admin-access/index.ts',
    ]);
    const naming: string[] = [];
    for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: src })) {
      if (file.endsWith('.test.ts') || allowed.has(file)) continue;
      if ((await Bun.file(src + file).text()).includes('passwordFloorMs')) naming.push(file);
    }
    expect(naming).toEqual([]);
    // The scan reads the tree it guards: main.ts is in it.
    expect(await Bun.file(src + 'main.ts').exists()).toBe(true);
  });

  test('no setting can lower it: the env schema, .env.example and the config keys name no floor', async () => {
    const src = new URL('../../', import.meta.url).pathname;
    const repo = new URL('../../../../../', import.meta.url).pathname;
    const sources = [src + 'config/env.ts', repo + '.env.example'];
    for await (const file of new Bun.Glob('*.sql').scan({ cwd: repo + 'packages/db/migrations' })) {
      sources.push(repo + 'packages/db/migrations/' + file);
    }
    const naming: string[] = [];
    for (const file of sources) {
      const text = await Bun.file(file).text();
      if (/password[_ ]?(step[_ ]?)?floor|floor[_ ]?ms/i.test(text)) naming.push(file);
    }
    expect(naming).toEqual([]);
    // The scan reads what it guards.
    expect(sources.length).toBeGreaterThan(2);
    expect(await Bun.file(sources[0]!).text()).toContain('APP_ENV');
  });

  test('the sign-in password step is the only admin route that checks a password against an account', async () => {
    // A new route that verified an admin's password outside the sign-in service would answer
    // without the floor. Own-account's check only refuses a new password equal to the current
    // one, for an admin already signed in, so it reveals nothing about another account.
    const module = new URL('./', import.meta.url).pathname;
    const verifying: string[] = [];
    for await (const file of new Bun.Glob('**/*.ts').scan({ cwd: module })) {
      if (file.endsWith('.test.ts')) continue;
      if (/\bverifyPassword\b/.test(await Bun.file(module + file).text())) verifying.push(file);
    }
    expect(verifying.sort()).toEqual([
      'application/own-account.ts',
      'application/sign-in.ts',
      'index.ts',
    ]);
  });
});
