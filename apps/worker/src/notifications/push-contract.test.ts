import { describe, expect, test } from 'bun:test';
import type { PushMessage, PushSender } from '@1minitman/messaging';
import { contractCheckedSender, pushContractProblems } from './push-contract.test-support';

// P-1400 (TRX-1175): the check the push suites run on every message catches each breach.

const data = {
  v: 1,
  notification_id: '01890f4e-7a3b-7c2d-8e4f-0123456789ab',
  template: 'N06',
  deep_link: 'D9-Chat',
  target: {},
  silent: false,
};
const to = 'ExpoPushToken[x]';

describe('pushContractProblems', () => {
  test('a message to the contract has none', () => {
    expect(
      pushContractProblems({ to, data, interruptionLevel: 'timeSensitive', channelId: 'security' }),
    ).toEqual([]);
  });

  test('no data, bad data, an unknown level or channel: each is named', () => {
    expect(pushContractProblems({ to })).toHaveLength(1);
    expect(pushContractProblems({ to, data: { ...data, name: 'Zara' } })[0]).toStartWith('data:');
    const level = 'critical' as PushMessage['interruptionLevel'];
    expect(pushContractProblems({ to, data, interruptionLevel: level })).toEqual([
      'interruptionLevel: critical',
    ]);
    expect(pushContractProblems({ to, data, channelId: 'default' })).toEqual([
      'channelId: default',
    ]);
  });
});

describe('contractCheckedSender', () => {
  test('records breaches and still passes every message on', async () => {
    const seen: PushMessage[][] = [];
    const inner: PushSender = {
      provider: 'expo',
      send: (messages) => {
        seen.push([...messages]);
        return Promise.resolve(messages.map((_, i) => ({ status: 'ok' as const, id: `t${i}` })));
      },
    };
    const problems: string[] = [];
    const checked = contractCheckedSender(inner, problems);
    expect(checked.provider).toBe('expo');
    const tickets = await checked.send([
      { to, data },
      { to, data: { v: 2 } },
    ]);
    expect(tickets).toHaveLength(2);
    expect(seen[0]).toHaveLength(2);
    expect(problems).toHaveLength(1);
  });
});
