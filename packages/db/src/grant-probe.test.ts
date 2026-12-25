import { describe, expect, test } from 'bun:test';
import { ProbeRefusedError, probeDatabase, probeEnvironment, probeTarget } from './grant-probe';

// P-0986 (TRX-761): the grant probe touches only a throwaway database on this machine, and only
// a plain object name and a privilege from its list reach SQL.
const local = 'postgres://minitman:secret@localhost:5432/t_aca_probe';

describe('grant probe guard', () => {
  test('a local throwaway database is the only place it runs', () => {
    expect(probeDatabase(undefined, local)).toBe('t_aca_probe');
    expect(probeDatabase('local', local.replace('localhost', '127.0.0.1'))).toBe('t_aca_probe');
    for (const [env, url] of [
      ['staging', local],
      ['production', local],
      ['local', 'postgres://minitman:secret@db.example.com:5432/t_aca_probe'],
      ['local', 'postgres://minitman:secret@localhost:5432/minitman'],
      ['local', 'not a url'],
      ['local', undefined],
    ] as const) {
      expect(() => probeDatabase(env, url)).toThrow(ProbeRefusedError);
    }
  });

  test('every database URL the tests inherit names the same throwaway database here', () => {
    const at = (name: string, host = 'localhost') => `postgres://user:secret@${host}:5432/${name}`;
    const base = { APP_ENV: 'local', DATABASE_MIGRATION_URL: at('t_aca_probe') };
    expect(
      probeEnvironment({
        ...base,
        DATABASE_URL: at('t_aca_probe'),
        ADMIN_DATABASE_URL: at('t_aca_probe', '127.0.0.1'),
        WORKER_DATABASE_URL: at('t_aca_probe'),
        BACKUP_DATABASE_URL: '',
        OTHER_SETTING: 'postgres://elsewhere/db',
      }),
    ).toBe('t_aca_probe');
    for (const key of [
      'DATABASE_URL',
      'ADMIN_DATABASE_URL',
      'WORKER_DATABASE_URL',
      'QUEUE_DATABASE_URL',
    ]) {
      // Another database on this machine.
      expect(() => probeEnvironment({ ...base, [key]: at('minitman') })).toThrow(ProbeRefusedError);
      // The same name on another host.
      expect(() =>
        probeEnvironment({ ...base, [key]: at('t_aca_probe', 'db.example.com') }),
      ).toThrow(ProbeRefusedError);
      expect(() => probeEnvironment({ ...base, [key]: 'not a url' })).toThrow(ProbeRefusedError);
    }
    // And the migration URL is checked as before.
    expect(() => probeEnvironment({ APP_ENV: 'local' })).toThrow(ProbeRefusedError);
  });

  test('a refusal never repeats the password', () => {
    try {
      probeDatabase('local', 'postgres://minitman:hunter22@db.example.com:5432/t_x');
    } catch (error) {
      expect((error as Error).message).not.toContain('hunter22');
    }
    try {
      probeEnvironment({
        DATABASE_MIGRATION_URL: local,
        DATABASE_URL: 'postgres://minitman:hunter22@db.example.com:5432/t_aca_probe',
      });
    } catch (error) {
      expect((error as Error).message).not.toContain('hunter22');
    }
  });

  test('takes a sequence or a table, a plain name and a known privilege', () => {
    expect(
      probeTarget({ kind: 'sequence', name: 'report_public_ref_seq', privilege: 'USAGE' }),
    ).toEqual({
      kind: 'sequence',
      name: 'report_public_ref_seq',
      privilege: 'USAGE',
    });
    expect(probeTarget({ kind: 'table', name: 'sessions', privilege: 'DELETE' }).privilege).toBe(
      'DELETE',
    );
    for (const input of [
      { kind: '', name: 'x', privilege: 'USAGE' },
      { kind: 'sequence', name: 'x; DROP TABLE users', privilege: 'USAGE' },
      { kind: 'sequence', name: 'x', privilege: 'ALL' },
      { kind: 'sequence', name: 'x', privilege: 'INSERT' },
      { kind: 'table', name: 'Users', privilege: 'SELECT' },
    ]) {
      expect(() => probeTarget(input)).toThrow(ProbeRefusedError);
    }
  });
});
