import { describe, expect, test } from 'bun:test';
import { trimTrailingSlashes } from './keys';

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
