import { describe, expect, test } from 'bun:test';
import type { Tx } from '@1minitman/db';
import type { ApprovalExecutor } from '../../admin-access';
import { changedTitle, configChangedEvent, withConfigNews } from './config-news';

// GAP-MOD02-34 (decided in GAP-MOD02-37): the wrapper adds the bell rows in the change's
// transaction and sends config.changed only after commit, after the executor's own hook.

/** A transaction that answers the super-admin query with two ids and records every statement. */
const fakeTx = () => {
  const statements: number[] = [];
  let calls = 0;
  const tx = {
    execute: () => {
      calls += 1;
      statements.push(calls);
      // The first statement is superAdminRecipients' query (GAP-MOD02-39).
      return Promise.resolve(calls === 1 ? [{ admin_id: 'a1' }, { admin_id: 'a2' }] : []);
    },
  } as unknown as Tx;
  return { tx, statements };
};

const executor = (log: string[], after: Record<string, unknown> | null = { value: 2 }) =>
  ({
    action: 'config.remote.update',
    permissionKey: 'config.remote',
    targetType: 'remote_config',
    parse: (change: Record<string, unknown>) => change,
    current: () => Promise.resolve({}),
    execute: () => {
      log.push('execute');
      return Promise.resolve({
        before: null,
        after,
        afterCommit: () => {
          log.push('own');
          return Promise.resolve();
        },
      });
    },
  }) as unknown as ApprovalExecutor;

const input = (targetId: string | null) => ({
  approvalId: '00000000-0000-0000-0000-000000000001',
  targetId,
  change: { value: 2 },
  requestedBy: '00000000-0000-0000-0000-000000000002',
  audit: () => Promise.resolve(),
});

describe('withConfigNews', () => {
  test('the bell in the change; config.changed to each super admin only after commit', async () => {
    const log: string[] = [];
    const sent: [string, unknown][] = [];
    const wrapped = withConfigNews(executor(log), 'remote_config', (adminId, event) => {
      sent.push([adminId, event]);
      return Promise.resolve();
    });
    const { tx, statements } = fakeTx();
    const done = await wrapped.execute(tx, input('app.key'));
    expect([log, statements, sent]).toEqual([['execute'], [1, 2], []]);
    await done.afterCommit?.();
    const event = configChangedEvent({
      kind: 'remote_config',
      key: 'app.key',
      action: 'config.remote.update',
    });
    expect([log, sent]).toEqual([
      ['execute', 'own'],
      [
        ['a1', event],
        ['a2', event],
      ],
    ]);
  });

  test('a create names the row it made; a failed send is swallowed', async () => {
    const sent: string[] = [];
    const wrapped = withConfigNews(executor([], { id: 42 }), 'city', (adminId, event) => {
      sent.push(`${adminId} ${(event.data as { key: string }).key}`);
      return Promise.reject(new Error('stream down'));
    });
    const done = await wrapped.execute(fakeTx().tx, input(null));
    expect(await done.afterCommit?.()).toBeUndefined();
    expect(sent).toEqual(['a1 42', 'a2 42']);
  });

  test('no news port: the bell only; no key at all reads as empty', async () => {
    const done = await withConfigNews(executor([], null), 'vendor').execute(
      fakeTx().tx,
      input(null),
    );
    expect(await done.afterCommit?.()).toBeUndefined();
  });

  test('the title is the decided copy with the kind and key', () => {
    expect(changedTitle('rate_limit', 'login.ip')).toBe(
      'Config change approved: rate_limit login.ip',
    );
  });
});
