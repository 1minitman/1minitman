import { describe, expect, test } from 'bun:test';
import { UA_INSPECT_MAX, userAgentFamily } from './user-agent';

// The user-agent family (MOD-17-API-01, P-0772): ordered token checks, a closed list.

describe('the user-agent family', () => {
  test('each family from a real-looking header; the more specific browser first', () => {
    const cases: [string, string][] = [
      ['okhttp/4.12.0', 'okhttp'],
      ['Dart/3.4 (dart:io)', 'Dart'],
      ['1minitman/1.0 CFNetwork/1494.0.7 Darwin/23.4.0', 'CFNetwork'],
      [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0',
        'Edge',
      ],
      [
        'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Chrome',
      ],
      [
        'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile Safari/604.1',
        'Chrome',
      ],
      ['Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0', 'Firefox'],
      [
        'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1',
        'Safari',
      ],
      ['curl/8.4.0', 'curl'],
      ['python-requests/2.31.0', 'python-requests'],
      ['Go-http-client/2.0', 'Go-http-client'],
      ['Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)', 'bot'],
      ['SomethingElse/1.0', 'other'],
    ];
    for (const [header, family] of cases)
      expect({ header, family: userAgentFamily(header) }).toEqual({ header, family });
  });

  test('no header is unknown; only the first 512 characters are read', () => {
    expect(userAgentFamily(undefined)).toBe('unknown');
    expect(userAgentFamily(null)).toBe('unknown');
    expect(userAgentFamily('   ')).toBe('unknown');
    expect(userAgentFamily(`${'x'.repeat(UA_INSPECT_MAX)}curl/8.0`)).toBe('other');
    expect(userAgentFamily(`${'x'.repeat(UA_INSPECT_MAX - 10)}curl/8.0`)).toBe('curl');
  });

  test('a long hostile header is classified quickly (no backtracking)', () => {
    const started = performance.now();
    userAgentFamily('a'.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(50);
  });
});
