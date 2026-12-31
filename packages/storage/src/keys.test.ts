import { describe, expect, test } from 'bun:test';
import { isLoopbackEndpoint, trimTrailingSlashes } from './keys';

describe('trimTrailingSlashes', () => {
  test('removes every trailing slash and nothing else', () => {
    expect(trimTrailingSlashes('https://r2.example/')).toBe('https://r2.example');
    expect(trimTrailingSlashes('https://r2.example///')).toBe('https://r2.example');
    expect(trimTrailingSlashes('https://r2.example')).toBe('https://r2.example');
    expect(trimTrailingSlashes('///')).toBe('');
    expect(trimTrailingSlashes('')).toBe('');
  });

  test('stays linear on a long run of slashes', () => {
    const input = `x${'/'.repeat(200_000)}y${'/'.repeat(200_000)}`;
    const started = performance.now();
    expect(trimTrailingSlashes(input)).toBe(`x${'/'.repeat(200_000)}y`);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('isLoopbackEndpoint (P-1294)', () => {
  test('this machine, by name or address, with any scheme, port or path', () => {
    for (const endpoint of [
      'http://localhost:8333',
      'http://LOCALHOST:8333/',
      'https://localhost',
      'http://127.0.0.1:9000',
      'http://[::1]:8333',
      'http://localhost:8333/some/path',
    ]) {
      expect(isLoopbackEndpoint(endpoint)).toBe(true);
    }
  });

  test('any other host, and text that is not a URL', () => {
    for (const endpoint of [
      'https://acct.r2.cloudflarestorage.com',
      'https://acct.eu.r2.cloudflarestorage.com',
      'http://192.168.1.20:8333',
      'http://10.0.2.2:8333',
      'http://127.0.0.2:8333',
      'http://0.0.0.0:8333',
      'http://localhost.example.com',
      'http://evil.example/localhost',
      'localhost:8333',
      'not a url',
      '',
    ]) {
      expect(isLoopbackEndpoint(endpoint)).toBe(false);
    }
  });
});
