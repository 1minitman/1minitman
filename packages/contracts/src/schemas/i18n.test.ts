import { describe, expect, test } from 'bun:test';
import { AdminI18nListQuerySchema } from './i18n';

// `GET /i18n` takes one key exactly (`key`) or a surface's prefix (`key_prefix`), never both.
describe('translation list query', () => {
  test('an exact key passes', () => {
    const parsed = AdminI18nListQuerySchema.safeParse({ limit: '25', key: 'n10.body' });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.key).toBe('n10.body');
  });

  test('a prefix alone still passes', () => {
    expect(AdminI18nListQuerySchema.safeParse({ limit: '25', key_prefix: 'n10.' }).success).toBe(
      true,
    );
  });

  test('both together are refused on `key`', () => {
    const parsed = AdminI18nListQuerySchema.safeParse({
      limit: '25',
      key: 'n10.body',
      key_prefix: 'n10.',
    });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(['key']);
  });

  test('a key outside the key pattern is refused', () => {
    expect(AdminI18nListQuerySchema.safeParse({ limit: '25', key: 'x' }).success).toBe(false);
    expect(AdminI18nListQuerySchema.safeParse({ limit: '25', key: 'a b' }).success).toBe(false);
  });
});
