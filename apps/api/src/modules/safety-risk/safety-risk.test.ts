import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  countryFilter,
  deviceBanExecutor,
  deviceUnbanExecutor,
  linkVersion,
  linkView,
  memberVisible,
  newGoldAbroadLimit,
  registerRiskExecutors,
  riskCursor,
  unblockRate,
} from './index';
import { createApprovalRegistry } from '../admin-access';
import { buildOpenApiDocument } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';

// A17 risk rules without a database (MOD-09-API-09b, P-0499; TRX-289).

describe('who counts which country', () => {
  test('a global admin counts every country, or the one asked for', () => {
    expect(countryFilter([{ kind: 'global', value: null }])).toEqual({ all: true });
    expect(countryFilter([{ kind: 'global', value: null }], 'NG')).toEqual({
      all: false,
      countries: ['NG'],
    });
  });

  test('a country admin counts their countries, narrowed to the one asked; others give none', () => {
    const scopes = [
      { kind: 'country' as const, value: 'GH' },
      { kind: 'country' as const, value: 'NG' },
      { kind: 'country' as const, value: 'GH' },
    ];
    expect(countryFilter(scopes)).toEqual({ all: false, countries: ['GH', 'NG'] });
    expect(countryFilter(scopes, 'NG')).toEqual({ all: false, countries: ['NG'] });
    expect(countryFilter(scopes, 'KE')).toEqual({ all: false, countries: [] });
  });

  test('queue, own and city scopes are case scopes: they count no country here', () => {
    expect(
      countryFilter([
        { kind: 'queue', value: 'report' },
        { kind: 'own', value: null },
        { kind: 'city', value: 'lagos' },
        { kind: 'country', value: null },
      ]),
    ).toEqual({ all: false, countries: [] });
  });

  test('a member is visible when their country is counted; no country is visible only globally', () => {
    expect(memberVisible({ all: true }, null)).toBe(true);
    expect(memberVisible({ all: false, countries: ['GH'] }, 'GH')).toBe(true);
    expect(memberVisible({ all: false, countries: ['GH'] }, 'NG')).toBe(false);
    expect(memberVisible({ all: false, countries: ['GH'] }, null)).toBe(false);
  });
});

describe('figures', () => {
  test('the new-Gold-abroad limit is a whole number 0 to 1000, else the seed 2', () => {
    expect(newGoldAbroadLimit(0)).toBe(0);
    expect(newGoldAbroadLimit(5)).toBe(5);
    expect(newGoldAbroadLimit(1000)).toBe(1000);
    expect(newGoldAbroadLimit(1001)).toBe(2);
    expect(newGoldAbroadLimit(-1)).toBe(2);
    expect(newGoldAbroadLimit(1.5)).toBe(2);
    expect(newGoldAbroadLimit('3')).toBe(2);
    expect(newGoldAbroadLimit(null)).toBe(2);
  });

  test('the unblock rate is unblocks over blocks, bounded 0 to 1; no blocks is 0', () => {
    expect(unblockRate(0, 0)).toBe(0);
    expect(unblockRate(4, 1)).toBe(0.25);
    expect(unblockRate(2, 5)).toBe(1);
    expect(unblockRate(3, -1)).toBe(0);
  });

  test("a link's version is its reviewed_at, or unreviewed", () => {
    expect(linkVersion(null)).toBe('unreviewed');
    expect(linkVersion('2026-12-14T03:00:00.000000Z')).toBe('2026-12-14T03:00:00.000000Z');
  });
});

describe('cursors of the hash and IP lists', () => {
  const hash = 'a'.repeat(64);
  const devices = riskCursor('admin.risk.devices', 'hash');
  const ips = riskCursor('admin.risk.ips', 'ip');

  test('a cursor reads back for its own list and sort', () => {
    const value = devices.encode({ sort: 'risk_score:desc', key: '0.5', id: hash });
    expect(devices.decode(value, 'risk_score:desc', 'numeric')).toEqual({
      sort: 'risk_score:desc',
      key: '0.5',
      id: hash,
    });
    const at = ips.encode({
      sort: 'updated_at:desc',
      key: '2026-12-14T03:00:00.000000Z',
      id: '2001:db8::1',
    });
    expect(ips.decode(at, 'updated_at:desc', 'timestamp')?.id).toBe('2001:db8::1');
  });

  test('another list, another sort, a bad key or id, or not a cursor reads as null', () => {
    const value = devices.encode({ sort: 'risk_score:desc', key: '0.5', id: hash });
    expect(ips.decode(value, 'risk_score:desc', 'numeric')).toBeNull();
    expect(devices.decode(value, 'last_seen_at:desc', 'timestamp')).toBeNull();
    expect(
      devices.decode(
        devices.encode({ sort: 'risk_score:desc', key: 'x; drop', id: hash }),
        'risk_score:desc',
        'numeric',
      ),
    ).toBeNull();
    expect(
      devices.decode(
        devices.encode({ sort: 'last_seen_at:desc', key: 'yesterday', id: hash }),
        'last_seen_at:desc',
        'timestamp',
      ),
    ).toBeNull();
    expect(
      devices.decode(
        devices.encode({ sort: 'risk_score:desc', key: '0.5', id: 'not-a-hash' }),
        'risk_score:desc',
        'numeric',
      ),
    ).toBeNull();
    expect(
      ips.decode(
        ips.encode({ sort: 'risk_score:desc', key: '0.5', id: '999.1.1.1' }),
        'risk_score:desc',
        'numeric',
      ),
    ).toBeNull();
    expect(devices.decode('not base64 json', 'risk_score:desc', 'numeric')).toBeNull();
    expect(
      devices.decode(Buffer.from('"text"').toString('base64url'), 'risk_score:desc', 'numeric'),
    ).toBeNull();
    expect(
      devices.decode(
        Buffer.from(
          JSON.stringify({ l: 'admin.risk.devices', s: 'risk_score:desc', k: 1, i: hash }),
        ).toString('base64url'),
        'risk_score:desc',
        'numeric',
      ),
    ).toBeNull();
  });
});

describe('a link as the member asked for reads it', () => {
  const row = {
    id: '01900000-0000-7000-8000-0000000000a1',
    user_id: '01900000-0000-7000-8000-000000000001',
    linked_user_id: '01900000-0000-7000-8000-000000000002',
    link_type: 'device',
    confidence: '0.9500',
    review_status: 'confirmed',
    reviewed_by: '01900000-0000-7000-8000-0000000000ad',
    reviewer_name: null,
    reviewed_at: '2026-12-14T03:00:00.000000Z',
    created_at: '2026-12-13T03:00:00.000000Z',
    a_nickname: 'Ada',
    a_country: 'NG',
    a_erased: false,
    a_banned: false,
    b_nickname: 'Gone',
    b_country: 'GH',
    b_erased: true,
    b_banned: true,
  };

  test('from the first member: the other is linked, its ban and erasure shown', () => {
    expect(linkView(row, row.user_id)).toEqual({
      id: row.id,
      member: { user_id: row.user_id, nickname: 'Ada', country: 'NG', erased: false },
      linked: { user_id: row.linked_user_id, nickname: null, country: 'GH', erased: true },
      linked_banned: true,
      link_type: 'device',
      confidence: 0.95,
      review_status: 'confirmed',
      reviewed_by: { admin_id: row.reviewed_by, display_name: '' },
      reviewed_at: row.reviewed_at,
      created_at: row.created_at,
    });
  });

  test('from the second member the sides swap; an unreviewed link has no reviewer', () => {
    const view = linkView({ ...row, reviewed_by: null, reviewed_at: null }, row.linked_user_id);
    expect(view.member.user_id).toBe(row.linked_user_id);
    expect(view.linked.user_id).toBe(row.user_id);
    expect(view.linked_banned).toBe(false);
    expect(view.reviewed_by).toBeNull();
  });
});

describe('a link for a country-scoped admin', () => {
  const row = {
    id: '01900000-0000-7000-8000-0000000000a2',
    user_id: '01900000-0000-7000-8000-000000000003',
    linked_user_id: '01900000-0000-7000-8000-000000000004',
    link_type: 'phone',
    confidence: '0.8',
    review_status: 'unreviewed',
    reviewed_by: null,
    reviewer_name: null,
    reviewed_at: null,
    created_at: '2026-12-13T03:00:00.000000Z',
    a_nickname: 'Ada',
    a_country: 'GS',
    a_erased: false,
    a_banned: false,
    b_nickname: 'Bola',
    b_country: 'UM',
    b_erased: true,
    b_banned: true,
  };

  test('the side outside their countries shows its id only; type and confidence stay', () => {
    const view = linkView(row, row.user_id, { all: false, countries: ['GS'] });
    expect(view.member).toEqual({
      user_id: row.user_id,
      nickname: 'Ada',
      country: 'GS',
      erased: false,
    });
    expect(view.linked).toEqual({
      user_id: row.linked_user_id,
      nickname: null,
      country: null,
      erased: false,
    });
    expect(view.linked_banned).toBe(false);
    expect(view).toMatchObject({ link_type: 'phone', confidence: 0.8 });
  });

  test('from the other side the asked member is masked too; a global admin sees both in full', () => {
    const fromB = linkView(row, row.linked_user_id, { all: false, countries: ['GS'] });
    expect(fromB.member).toEqual({
      user_id: row.linked_user_id,
      nickname: null,
      country: null,
      erased: false,
    });
    expect(fromB.linked.nickname).toBe('Ada');
    const full = linkView(row, row.user_id, { all: true });
    expect(full.linked).toEqual({
      user_id: row.linked_user_id,
      nickname: null,
      country: 'UM',
      erased: true,
    });
    expect(full.linked_banned).toBe(true);
  });
});

describe('device ban executors', () => {
  test('ban takes a ban reason of 5 to 500 characters and nothing else; unban takes nothing', () => {
    expect(deviceBanExecutor.parse({ ban_reason: 'farm of fake accounts' })).toEqual({
      ban_reason: 'farm of fake accounts',
    });
    expect(deviceBanExecutor.parse({ ban_reason: 'abc' })).toBeNull();
    expect(deviceBanExecutor.parse({ ban_reason: 'x'.repeat(501) })).toBeNull();
    expect(deviceBanExecutor.parse({ ban_reason: 'long enough', extra: 1 })).toBeNull();
    expect(deviceUnbanExecutor.parse({})).toEqual({});
    expect(deviceUnbanExecutor.parse(undefined)).toEqual({});
    expect(deviceUnbanExecutor.parse({ ban_reason: 'no' })).toBeNull();
  });

  test('both are four eyes under users.ban on the device row, with no scope: global only', () => {
    for (const executor of [deviceBanExecutor, deviceUnbanExecutor]) {
      expect(executor.permissionKey).toBe('users.ban');
      expect(executor.targetType).toBe('risk_device');
      expect(executor.scopeOf).toBeUndefined();
    }
    const registry = createApprovalRegistry();
    registerRiskExecutors(registry);
    expect(registry.actions()).toEqual(['risk.device.ban', 'risk.device.unban']);
  });
});

/**
 * Rule-33 test exception (api-coordinator, 16 Dec 2026, as in contracts' trust-signals.test.ts):
 * member paths the matcher below catches that are not a trust signal. Whole paths, compared
 * exactly, never patterns; each must still exist in the member document, so a stale one fails.
 */
const RULE_33_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  '/v1/me/trusted-contacts',
  // MOD-13 rule 13 trusted contacts, not a trust signal (P-0548)
  '/v1/me/trusted-contacts/{id}',
]);
const RULE_33_PATH = /risk|blocked_by_many|trust/;
const rule33Caught = (paths: readonly string[]): string[] =>
  paths.filter((path) => RULE_33_PATH.test(path) && !RULE_33_ALLOWED_PATHS.has(path));

describe('isolation', () => {
  const sources = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
    });

  test('rule 31: no statement of the module reads a message body, request note or report text', () => {
    const offenders = sources(import.meta.dir).filter((file) =>
      /\b(m|messages|d|dm_requests|r|reports|e|safety_escalations)\.(body|note|details|text)\b|\bbody\b|last_message_preview|\bpreview\b/.test(
        readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
          .join('\n'),
      ),
    );
    expect(offenders).toEqual([]);
  });

  test('rule 33: no member operation names blocks of another member or a trust signal', () => {
    const doc = buildOpenApiDocument(testAppDeps(), 'member') as {
      paths?: Record<string, Record<string, unknown>>;
    };
    const paths = Object.keys(doc.paths ?? {});
    const blockPaths = rule33Caught(paths);
    expect(blockPaths).toEqual([]);
    // No stale exception: each allowed path is still in the document.
    expect([...RULE_33_ALLOWED_PATHS].filter((path) => !paths.includes(path))).toEqual([]);
    expect(JSON.stringify(doc)).not.toContain('blocked_by_many');
    expect(JSON.stringify(doc)).not.toContain('unblock_rate');
  });

  test('rule 33: the path exceptions are exact; a near path is still caught', () => {
    expect(
      rule33Caught([
        '/v1/me/trusted-contacts',
        '/v1/me/trusted-contacts/{id}',
        '/v1/me/trusted-contacts/{id}/score',
        '/v1/me/trust',
        '/v1/me/risk',
      ]),
    ).toEqual(['/v1/me/trusted-contacts/{id}/score', '/v1/me/trust', '/v1/me/risk']);
  });
});
