import { describe, expect, test } from 'bun:test';
import {
  AdminNetworkWafSchema,
  cidrPrefix,
  CLOUDFLARE_IP_PREFIXES_TEXT,
  CLOUDFLARE_PUSHED_LISTS,
  cloudflareAcceptsCidr,
  pushedToCloudflare,
} from './admin-network-rules';

// P-1120 (TRX-894): what goes to Cloudflare's IP Access Rules (deny rules of scope `all`, of a
// size Cloudflare takes), and the WAF page's shape.

describe('IP rules at Cloudflare (P-1120)', () => {
  test('deny rules of scope all only are pushed, as block; an allow rule never is', () => {
    expect(CLOUDFLARE_PUSHED_LISTS).toEqual({ deny: 'block' });
    expect([
      pushedToCloudflare('deny', 'all'),
      pushedToCloudflare('allow', 'all'),
      pushedToCloudflare('deny', 'api'),
      pushedToCloudflare('deny', 'admin'),
      pushedToCloudflare('toString', 'all'),
    ]).toEqual([true, false, false, false, false]);
  });

  test('a single address, IPv4 /16 or /24 and IPv6 /32, /48 or /64 are taken; other sizes are not', () => {
    const accepted = [
      '198.51.100.7/32',
      '198.51.100.7',
      '198.51.100.0/24',
      '198.51.0.0/16',
      '2001:db8::1/128',
      '2001:db8::/64',
      '2001:db8::/48',
      '2001:db8::/32',
    ];
    const refused = [
      '198.51.100.0/28',
      '198.51.0.0/23',
      '10.0.0.0/8',
      '2001:db8::/56',
      '2001:db8::/16',
      '198.51.100.0/33',
      '2001:db8::/129',
      '198.51.100.0/x',
      '198.51.100.0/24/1',
      'not-a-network',
      '/24',
    ];
    expect(accepted.filter((c) => !cloudflareAcceptsCidr(c))).toEqual([]);
    expect(refused.filter((c) => cloudflareAcceptsCidr(c))).toEqual([]);
    expect(cidrPrefix('2001:db8::/48')).toEqual({ family: 'v6', length: 48 });
    expect(CLOUDFLARE_IP_PREFIXES_TEXT).toBe('IPv4 /32, /24 or /16; IPv6 /128, /64, /48 or /32');
  });

  test('the WAF page: unknown with nothing known still carries the drift', () => {
    expect(
      AdminNetworkWafSchema.safeParse({
        status: 'unknown',
        checked_at: null,
        zone: null,
        rules: [],
        usage: [],
        events_24h: [],
        sync: {
          state: 'drift',
          drift_count: 1,
          last_synced_at: null,
          api_only_count: 0,
          entries: [
            {
              rule_id: '00000000-0000-4000-8000-000000000001',
              cidr: '198.51.100.0/24',
              list: 'deny',
              kind: 'pending',
              since: '2026-12-27T10:00:00.000Z',
              sync_error: null,
            },
          ],
        },
      }).success,
    ).toBe(true);
  });
});
