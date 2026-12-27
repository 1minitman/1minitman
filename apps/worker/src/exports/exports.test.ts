import { describe, expect, test } from 'bun:test';
import {
  createExportsAdminBuild,
  EXPORT_BUILD_EXPIRE_SECONDS,
  EXPORT_LEASE_MS,
  parseLinkHours,
  planOf,
  requestOf,
} from '../jobs/exports-admin-build';
import {
  BILLING_TABLES,
  billingColumns,
  billingExportKey,
  cellOf,
  csvHead,
  csvRow,
  REVENUE_COLUMNS,
  revenueExportKey,
} from './billing-file';
import { matrixCsv, matrixExportKey } from './matrix-file';
import {
  AUDIT_EXPORT_COLUMNS,
  auditExportKey,
  csvHeader,
  csvLine,
  guardCell,
  jsonLine,
  type AuditExportRow,
} from './audit-file';
import { exportStorageFromEnv, exportStorageFromProcess } from './settings';

const row = (values: Partial<AuditExportRow>): AuditExportRow =>
  ({
    ...Object.fromEntries(AUDIT_EXPORT_COLUMNS.map((column) => [column, null])),
    ...values,
  }) as AuditExportRow;

describe('the audit export file', () => {
  test('guards display cells that a spreadsheet would run as a formula', () => {
    for (const value of ['=1+1', '+1', '-1', '@x', '\tx', '\rx', "'x"]) {
      expect(guardCell(value)).toBe(`'${value}`);
    }
    expect(guardCell('plain')).toBe('plain');
    expect(guardCell('')).toBe('');
  });

  test('CSV: RFC 4180 quoting, NULL as an empty cell, hash columns never guarded', () => {
    const line = csvLine(
      row({ chain_seq: '7', reason: '=a, "b"', hash_input: '=["v2"]', row_hash: 'ab' }),
    );
    const cells = line.slice(0, -2).split(',');
    expect(cells[0]).toBe('7');
    expect(line).toContain(`"'=a, ""b"""`);
    expect(line).toContain(`"=[""v2""]"`);
    expect(line.endsWith('\r\n')).toBe(true);
    expect(csvHeader()).toBe(`${AUDIT_EXPORT_COLUMNS.join(',')}\r\n`);
  });

  test('JSONL: text as JSON strings, before and after as the JSON they hold', () => {
    const line = jsonLine(
      row({ chain_seq: '1', after: '{"n": 12345678901234567890}', reason: '=x' }),
    );
    expect(line.endsWith('}\n')).toBe(true);
    expect(line).toContain('"chain_seq":"1"');
    expect(line).toContain('"after":{"n": 12345678901234567890}');
    expect(line).toContain('"reason":"=x"');
    expect(line).toContain('"before":null');
  });

  test('one object key per export', () => {
    expect(auditExportKey('0193', 'csv')).toBe('audit/0193.csv');
    expect(auditExportKey('0193', 'jsonl')).toBe('audit/0193.jsonl');
  });
});

describe('the build checks', () => {
  test('an attempt expires before its lease ends, so two workers never build one export', () => {
    const job = createExportsAdminBuild({ storage: () => ({ ok: false, missing: [] }) });
    expect(job.expireInSeconds).toBe(EXPORT_BUILD_EXPIRE_SECONDS);
    expect(EXPORT_BUILD_EXPIRE_SECONDS * 1000).toBeLessThan(EXPORT_LEASE_MS);
  });

  test('link hours: a whole number within 1–24, else none', () => {
    expect(parseLinkHours(24)).toBe(24);
    expect(parseLinkHours(1)).toBe(1);
    for (const value of [0, 25, 1.5, '24', null, undefined])
      expect(parseLinkHours(value)).toBeNull();
  });

  const claim = (filters: Record<string, unknown>, format = 'csv') => ({
    id: 'x',
    module: 'A07',
    kind: 'audit_log',
    format,
    filters: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z', ...filters },
    claimedAt: new Date(),
  });

  test('the stored request is checked again', () => {
    expect(requestOf(claim({ action: 'member.', include_hashes: true }))).toMatchObject({
      format: 'csv',
      filters: { action: 'member.' },
    });
    expect(() => requestOf(claim({}, 'xlsx'))).toThrow('format');
    expect(() => requestOf(claim({ to: 'soon' }))).toThrow('range');
    expect(() => requestOf(claim({ admin_id: 5 }))).toThrow('filters');
  });
});

describe('export storage settings', () => {
  test('names what is missing, never values', () => {
    expect(exportStorageFromEnv({ APP_ENV: 'local' })).toEqual({
      ok: false,
      missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
    });
  });

  test('outside local a missing bucket name is missing, never a default (P-0532)', () => {
    const keys = { R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'id', R2_SECRET_ACCESS_KEY: 'secret' };
    for (const APP_ENV of [undefined, 'dev', 'demo', 'staging', 'production'] as const) {
      expect(exportStorageFromEnv({ APP_ENV, ...keys })).toEqual({
        ok: false,
        missing: ['R2_BUCKET_EXPORTS'],
      });
    }
    expect(
      exportStorageFromEnv({ APP_ENV: 'staging', ...keys, R2_BUCKET_EXPORTS: 'staging-exports' }),
    ).toMatchObject({ ok: true, target: { bucket: 'staging-exports' } });
  });

  test('the account endpoint and the exports bucket by default; an endpoint overrides', () => {
    const settings = exportStorageFromEnv({
      APP_ENV: 'local',
      R2_ACCOUNT_ID: 'acct',
      R2_ACCESS_KEY_ID: 'id',
      R2_SECRET_ACCESS_KEY: 'secret',
    });
    expect(settings).toMatchObject({
      ok: true,
      target: { endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'exports' },
    });
    expect(
      exportStorageFromEnv({
        R2_ENDPOINT: 'http://127.0.0.1:9000',
        R2_ACCESS_KEY_ID: 'id',
        R2_SECRET_ACCESS_KEY: 'secret',
        R2_BUCKET_EXPORTS: 'exports-staging',
      }),
    ).toMatchObject({
      ok: true,
      target: { endpoint: 'http://127.0.0.1:9000', bucket: 'exports-staging' },
    });
  });

  test('read from the process environment, validated as the worker validates it at start', () => {
    const base = {
      APP_ENV: 'local',
      WORKER_DATABASE_URL: 'postgres://worker@localhost:5432/test',
      QUEUE_DATABASE_URL: 'postgres://queue@localhost:5432/test',
    };
    expect(exportStorageFromProcess(base)).toEqual({
      ok: false,
      missing: ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
    });
    expect(
      exportStorageFromProcess({
        ...base,
        R2_ACCOUNT_ID: ' acct ',
        R2_ACCESS_KEY_ID: 'id',
        R2_SECRET_ACCESS_KEY: 'secret',
        R2_BUCKET_EXPORTS: '',
      }),
    ).toMatchObject({
      ok: true,
      target: { endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'exports' },
    });
  });
});

describe('the permission matrix file (GAP-MOD01-42)', () => {
  const data = {
    permissions: [
      { key: 'users.read', domain: 'members', allowed_scopes: ['global', 'country', 'city'] },
      { key: 'audit.read', domain: 'access', allowed_scopes: ['global'] },
      { key: 'admins.read', domain: 'access', allowed_scopes: ['global'] },
    ],
    roles: [
      { id: 'r-custom', name: '=HYPERLINK("x")', is_system: false },
      { id: 'r-viewer', name: 'Viewer, read only', is_system: true },
      { id: 'r-admin', name: 'Admin', is_system: true },
    ],
    holds: [
      { role_id: 'r-admin', permission_key: 'users.read' },
      { role_id: 'r-admin', permission_key: 'audit.read' },
      { role_id: 'r-custom', permission_key: 'users.read' },
      { role_id: 'r-viewer', permission_key: 'admins.read' },
    ],
  };

  test('rows are permissions by domain, columns live roles system-first by name', () => {
    const { text, rowCount } = matrixCsv(data);
    expect(rowCount).toBe(3);
    expect(text.split('\r\n')).toEqual([
      // A role name is guarded against formulas and quoted when it holds a comma or a quote.
      `domain,permission,Admin,"Viewer, read only","'=HYPERLINK(""x"")"`,
      'access,admins.read,,global,',
      'access,audit.read,global,,',
      'members,users.read,global country city,,global country city',
      '',
    ]);
  });

  test('no roles gives the permission rows with empty cells; nothing at all, the header', () => {
    expect(matrixCsv({ ...data, roles: [], holds: [] }).text.split('\r\n')[1]).toBe(
      'access,admins.read',
    );
    expect(matrixCsv({ permissions: [], roles: [], holds: [] })).toEqual({
      text: 'domain,permission\r\n',
      rowCount: 0,
    });
  });

  test('one object key per export', () => {
    expect(matrixExportKey('abc')).toBe('roles/abc.csv');
  });
});

describe('what a claim builds', () => {
  const claim = (module: string, kind: string, format = 'csv') => ({
    id: 'x',
    module,
    kind,
    format,
    filters: { from: '2026-01-01T00:00:00Z', to: '2026-02-01T00:00:00Z' },
    claimedAt: new Date(),
  });

  test('an audit export and a matrix export by module and kind', () => {
    expect(planOf(claim('A07', 'audit_log', 'jsonl'))).toMatchObject({
      kind: 'audit',
      request: { format: 'jsonl' },
    });
    expect(planOf(claim('A05', 'role_matrix'))).toEqual({ kind: 'matrix' });
  });

  test('a matrix in another format, or a kind the job does not know, is refused', () => {
    expect(() => planOf(claim('A05', 'role_matrix', 'jsonl'))).toThrow('format');
    expect(() => planOf(claim('A07', 'role_matrix'))).toThrow('kind');
    // A09 `members` is the member export's plan now (MOD-05-API-02); A12 has none.
    expect(() => planOf(claim('A12', 'members'))).toThrow('kind');
  });
});

describe('billing and revenue files (P-0529)', () => {
  test('a whole number is written as itself; any other cell is guarded and quoted as needed', () => {
    expect(cellOf('975')).toBe('975');
    expect(cellOf('-975')).toBe('-975');
    expect(cellOf('-9.5')).toBe("'-9.5");
    expect(cellOf('=1+1')).toBe("'=1+1");
    expect(cellOf('a,b')).toBe('"a,b"');
    expect(cellOf(null)).toBe('');
    expect(csvRow(['a', 'b'], { a: '1', b: null })).toBe('1,\r\n');
    expect(csvHead(REVENUE_COLUMNS)).toBe(
      'day,provider,product,country,paid_count,gross_usd_cents,refunds_usd_cents\r\n',
    );
  });

  test('one object per export: a retry replaces it', () => {
    expect(billingExportKey('0193')).toBe('billing/0193.csv');
    expect(revenueExportKey('0193')).toBe('revenue/0193.csv');
  });

  test('no member detail column in any billing file', () => {
    for (const table of BILLING_TABLES) {
      for (const column of billingColumns(table)) {
        expect(column).not.toMatch(/email|phone|name|nickname|birth/);
      }
    }
  });
});
