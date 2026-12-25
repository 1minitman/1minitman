import { describe, expect, test } from 'bun:test';
import { ProbeRefusedError, probeDatabase, probeTarget } from './grant-probe';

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

  test('a refusal never repeats the password', () => {
    try {
      probeDatabase('local', 'postgres://minitman:hunter22@db.example.com:5432/t_x');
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
