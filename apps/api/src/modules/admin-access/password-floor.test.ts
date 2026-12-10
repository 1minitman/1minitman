import { describe, expect, test } from 'bun:test';
import { PASSWORD_STEP_FLOOR_MS } from './application/sign-in';

/**
 * Rule 8 (MOD-01): every password-step answer waits the same floor, so an unknown e-mail and a
 * wrong password take as long. `passwordFloorMs` lowers it for suites that do not test rule 8;
 * these checks keep it a test-only option. The floor itself is timed through the real wiring in
 * `sign-in.test.ts`, which builds the access without the option.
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
});
