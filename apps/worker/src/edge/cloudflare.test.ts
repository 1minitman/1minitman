import { describe, expect, test } from 'bun:test';
import {
  CloudflarePlaceholderError,
  CloudflareRefusedError,
  CloudflareUnavailableError,
  edgeTargetOf,
  IP_ACCESS_PORT_METHODS,
  isOwnedNote,
  ownedNote,
  ruleIdOfNote,
} from './cloudflare';
import { fakeCloudflare } from './cloudflare-fake.test-support';
import { ipAccessRulesFromProcess, placeholderIpAccessRules } from './placeholders';

// The worker's Cloudflare IP Access Rules port (MOD-17-WRK-01, P-1120; rule 16).

const RULE = '00000000-0000-4000-8000-0000000000a1';

describe('the IP Access Rules port (P-1120)', () => {
  test('rule 16: the IP access port has no method that changes anything but IP Access Rules', async () => {
    const methods = (port: object) => Object.keys(port).sort();
    expect([...IP_ACCESS_PORT_METHODS].sort()).toEqual([
      'createIpAccessRule',
      'deleteIpAccessRule',
      'listIpAccessRules',
    ]);
    // The placeholder is the port and nothing else: no general request method.
    expect(methods(placeholderIpAccessRules('local'))).toEqual([...IP_ACCESS_PORT_METHODS].sort());
    // A rule without our tag is never deleted, by the placeholder or the fake.
    const foreign = {
      id: 'x',
      mode: 'block',
      target: 'ip' as const,
      value: '192.0.2.1',
      note: 'hand made',
    };
    await expect(placeholderIpAccessRules('local').deleteIpAccessRule(foreign)).rejects.toThrow(
      CloudflareRefusedError,
    );
    const fake = fakeCloudflare();
    const made = fake.addForeign({
      mode: 'block',
      target: 'ip',
      value: '192.0.2.1',
      note: 'hand made',
    });
    expect(await fake.listIpAccessRules()).toEqual([]);
    await expect(fake.deleteIpAccessRule(made)).rejects.toMatchObject({ code: 'not_owned' });
    expect(fake.rules.has(made.id)).toBe(true);
  });

  test('our rules are tagged with the rule id; any other note is not ours', () => {
    expect(ownedNote(RULE)).toBe(`1mm:ip_rule:${RULE}`);
    expect([isOwnedNote(ownedNote(RULE)), isOwnedNote('office'), isOwnedNote(null)]).toEqual([
      true,
      false,
      false,
    ]);
    expect([ruleIdOfNote(ownedNote(RULE)), ruleIdOfNote('office')]).toEqual([RULE, null]);
  });

  test('prefixes map to Cloudflare targets; a size it does not take has none', () => {
    expect([
      edgeTargetOf('192.0.2.7/32'),
      edgeTargetOf('2001:db8::1/128'),
      edgeTargetOf('192.0.2.0/24'),
      edgeTargetOf('198.51.0.0/16'),
      edgeTargetOf('2001:db8::/48'),
      edgeTargetOf('192.0.2.0/28'),
      edgeTargetOf('2001:db8::/56'),
    ]).toEqual([
      { target: 'ip', value: '192.0.2.7' },
      { target: 'ip6', value: '2001:db8::1' },
      { target: 'ip_range', value: '192.0.2.0/24' },
      { target: 'ip_range', value: '198.51.0.0/16' },
      { target: 'ip_range', value: '2001:db8::/48' },
      null,
      null,
    ]);
  });

  test('the placeholder refuses every call in production; elsewhere it keeps rules for the process', async () => {
    const production = placeholderIpAccessRules('production');
    for (const call of [
      () => production.listIpAccessRules(),
      () => production.createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/24', mode: 'block' }),
      () =>
        production.deleteIpAccessRule({
          id: 'x',
          mode: 'block',
          target: 'ip',
          value: '192.0.2.1',
          note: ownedNote(RULE),
        }),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(CloudflarePlaceholderError);
    }
    const local = placeholderIpAccessRules('local');
    const made = await local.createIpAccessRule({
      ruleId: RULE,
      cidr: '192.0.2.0/24',
      mode: 'block',
    });
    expect(made).toEqual({ id: `placeholder-${RULE}` });
    await expect(
      local.createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/24', mode: 'block' }),
    ).rejects.toMatchObject({
      code: 'duplicate',
    });
    await expect(
      local.createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/28', mode: 'block' }),
    ).rejects.toMatchObject({
      code: 'invalid_target',
    });
    const [listed] = await local.listIpAccessRules();
    expect(listed).toMatchObject({ id: made.id, target: 'ip_range', note: ownedNote(RULE) });
    await local.deleteIpAccessRule(listed!);
    expect(await local.listIpAccessRules()).toEqual([]);
    // One store per process and environment, read when each run starts.
    const env = { APP_ENV: 'staging' };
    expect(ipAccessRulesFromProcess(env)).toBe(ipAccessRulesFromProcess(env));
    // P-1132: no APP_ENV is refused, never read as local.
    expect(() => ipAccessRulesFromProcess({})).toThrow(/APP_ENV/);
  });

  test('the fake fails as asked, and the errors carry codes, never text from Cloudflare', async () => {
    const fake = fakeCloudflare();
    for (const kind of [
      'rate_limited',
      'server',
      'timeout',
      'unauthorized',
      'limit_reached',
    ] as const) {
      fake.failNext(kind);
      const error = await fake
        .createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/24', mode: 'block' })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(
        kind === 'unauthorized' || kind === 'limit_reached'
          ? CloudflareRefusedError
          : CloudflareUnavailableError,
      );
    }
    expect(new CloudflareUnavailableError('rate_limited', 30)).toMatchObject({
      kind: 'rate_limited',
      retryAfterSeconds: 30,
      message: 'Cloudflare unavailable: rate_limited',
    });
    fake.limit = 0;
    await expect(
      fake.createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/24', mode: 'block' }),
    ).rejects.toMatchObject({
      code: 'limit_reached',
    });
    fake.limit = 10;
    await expect(
      fake.createIpAccessRule({ ruleId: RULE, cidr: '192.0.2.0/27', mode: 'block' }),
    ).rejects.toMatchObject({
      code: 'invalid_target',
    });
    fake.unreachable = true;
    await expect(fake.listIpAccessRules()).rejects.toMatchObject({ kind: 'unreachable' });
  });
});
