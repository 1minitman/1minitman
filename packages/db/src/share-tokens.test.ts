import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mintShareToken, SHARE_TOKEN_PATTERN, shareTokenHash } from './share-tokens';

describe('share tokens (P-0577)', () => {
  test('a minted token is 43 base64url characters and hashes to what was minted', () => {
    const { token, hash } = mintShareToken();
    expect(SHARE_TOKEN_PATTERN.test(token)).toBe(true);
    expect(shareTokenHash(token)!.equals(hash)).toBe(true);
    expect(hash.equals(createHash('sha256').update(Buffer.from(token, 'base64url')).digest())).toBe(
      true,
    );
    expect(mintShareToken().token).not.toBe(token);
  });

  test('text that is not a token has no hash', () => {
    for (const bad of ['', 'abc', `${'A'.repeat(42)}=`, `${'A'.repeat(42)}+`, 'A'.repeat(44)]) {
      expect(shareTokenHash(bad)).toBeNull();
    }
  });
});
