import { describe, expect, test } from 'bun:test';
import { riskCursor } from './risk';

// P-1355: a risk list cursor is the client's to send; an address id is taken only as `inet` takes it.
describe('the risk IP cursor', () => {
  const cursor = riskCursor('admin.risk.ips', 'ip');
  const make = (id: string) =>
    Buffer.from(JSON.stringify({ l: 'admin.risk.ips', s: 'risk', k: '5', i: id })).toString(
      'base64url',
    );

  test('an address round-trips', () => {
    expect(cursor.decode(make('192.0.2.1'), 'risk', 'numeric')).toEqual({
      sort: 'risk',
      key: '5',
      id: '192.0.2.1',
    });
    expect(cursor.decode(make('2001:db8::1'), 'risk', 'numeric')?.id).toBe('2001:db8::1');
  });

  test('an id inet does not take is a bad cursor, never a cast error', () => {
    for (const id of ['fe80::1%eth0', '999.1.1.1', '1.2.3', 'not-an-ip', '192.0.2.1, 10.0.0.1']) {
      expect(cursor.decode(make(id), 'risk', 'numeric')).toBeNull();
    }
  });
});
