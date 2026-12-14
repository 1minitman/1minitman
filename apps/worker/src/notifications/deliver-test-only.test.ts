import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';

// P-0495: `DeliveryDeps.onlyNotificationIds` narrows delivery to given rows, for tests only. No source
// of the worker may set it: the job's deps never carry it and nothing reads it from env or config.

describe('DeliveryDeps.onlyNotificationIds is for tests only', () => {
  test('no worker source outside tests names it, beyond its own definition', async () => {
    const root = new URL('../', import.meta.url).pathname;
    const naming: string[] = [];
    for await (const file of new Glob('**/*.ts').scan({ cwd: root })) {
      if (file.endsWith('.test.ts') || file === 'notifications/deliver.ts') continue;
      if ((await Bun.file(`${root}${file}`).text()).includes('onlyNotificationIds'))
        naming.push(file);
    }
    expect(naming).toEqual([]);
  });
});
