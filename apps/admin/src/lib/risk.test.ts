import { describe, expect, it } from 'vitest';
import {
  banReasonOk,
  currentTab,
  daySeries,
  daysQuery,
  deviceAction,
  deviceQuery,
  ipQuery,
  linkEtag,
  percent,
  riskSearch,
  riskTabsFor,
  shortHash,
  tabSearch,
  warnedByPair,
} from './risk';

const USER = '0d9e6c1a-4b7f-4a52-9a43-0c7d2c1f9e10';
const holding =
  (...keys: string[]) =>
  (key: string) =>
    keys.includes(key);

describe('the risk page search (P-0795)', () => {
  it('keeps only what is valid and leaves the defaults out', () => {
    expect(riskSearch({ tab: 'devices', days: '7', country: 'NG', user: USER })).toEqual({
      tab: 'devices',
      days: 7,
      country: 'NG',
      user: USER,
    });
    expect(riskSearch({ tab: 'zz', days: '30', country: 'ng', user: 'x', ip: '10.0.0.1' })).toEqual(
      {},
    );
    expect(riskSearch({ days: '0' })).toEqual({});
    expect(riskSearch({ days: '91' })).toEqual({});
    expect(riskSearch({ days: '2.5' })).toEqual({});
  });

  it('opens each tab for its own permission; either permission opens the page', () => {
    expect(riskTabsFor(holding('cases.read'))).toEqual(['cross_border', 'blocks', 'links']);
    expect(riskTabsFor(holding('network.read'))).toEqual(['devices', 'ips']);
    expect(riskTabsFor(holding())).toEqual([]);
  });

  it('shows the tab asked for when it is theirs, else their first; that first is left out', () => {
    const network = riskTabsFor(holding('network.read'));
    expect(currentTab({ tab: 'blocks' }, network)).toBe('devices');
    expect(currentTab({ tab: 'ips' }, network)).toBe('ips');
    expect(currentTab({}, network)).toBe('devices');
    expect(tabSearch({ tab: 'ips', days: 7 }, 'devices', network)).toEqual({ days: 7 });
    expect(tabSearch({}, 'ips', network)).toEqual({ tab: 'ips' });
  });

  it('asks for the window, 30 days by default, and the country when one is set', () => {
    expect(daysQuery({})).toEqual({ days: 30 });
    expect(daysQuery({ days: 7, country: 'GH' })).toEqual({ days: 7, country: 'GH' });
  });
});

describe('the device and IP queries', () => {
  it('sends a filter only when one is chosen', () => {
    expect(deviceQuery({ sort: 'risk_score:desc', banned: '' })).toEqual({
      limit: 50,
      sort: 'risk_score:desc',
    });
    expect(deviceQuery({ sort: 'last_seen_at:desc', banned: 'true' }, 'c1')).toEqual({
      limit: 50,
      sort: 'last_seen_at:desc',
      banned: 'true',
      cursor: 'c1',
    });
    expect(ipQuery({ sort: 'updated_at:desc', is_vpn: 'false', is_hosting: '' })).toEqual({
      limit: 50,
      sort: 'updated_at:desc',
      is_vpn: 'false',
    });
  });
});

describe('the display', () => {
  it('shows scores as whole percentages and a hash by its start', () => {
    expect(percent(0.8)).toBe('80%');
    expect(percent(0.126)).toBe('13%');
    expect(shortHash('a'.repeat(64))).toBe(`${'a'.repeat(12)}…`);
  });

  it('puts a day series in day order', () => {
    expect(
      daySeries([
        { day: '2026-12-02', count: 3 },
        { day: '2026-12-01', count: 1 },
      ]),
    ).toEqual({ categories: ['2026-12-01', '2026-12-02'], values: [1, 3] });
  });

  it('sums warned messages by country pair over the window, most first', () => {
    expect(
      warnedByPair([
        { day: '2026-12-01', sender_country: 'NG', receiver_country: 'GB', count: 2 },
        { day: '2026-12-01', sender_country: 'GH', receiver_country: null, count: 4 },
        { day: '2026-12-02', sender_country: 'NG', receiver_country: 'GB', count: 3 },
      ]),
    ).toEqual([
      { sender: 'NG', receiver: 'GB', count: 5 },
      { sender: 'GH', receiver: null, count: 4 },
    ]);
  });
});

describe('the writes', () => {
  it('sends a link’s review time as If-Match, or "unreviewed"', () => {
    expect(linkEtag({ reviewed_at: null })).toBe('"unreviewed"');
    expect(linkEtag({ reviewed_at: '2026-12-01T10:00:00.123456Z' })).toBe(
      '"2026-12-01T10:00:00.123456Z"',
    );
  });

  it('takes a ban reason of 5 to 500 characters', () => {
    expect(banReasonOk('    abcd ')).toBe(false);
    expect(banReasonOk('abcde')).toBe(true);
    expect(banReasonOk('x'.repeat(500))).toBe(true);
    expect(banReasonOk('x'.repeat(501))).toBe(false);
  });

  it('offers ban or unban, and neither while a request waits', () => {
    expect(deviceAction({ banned_at: null, pending_approval_id: null })).toBe('ban');
    expect(deviceAction({ banned_at: '2026-12-01T10:00:00Z', pending_approval_id: null })).toBe(
      'unban',
    );
    expect(deviceAction({ banned_at: null, pending_approval_id: USER })).toBe('waiting');
  });
});
