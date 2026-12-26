import { describe, expect, test } from 'bun:test';
import { z } from './zod-client';

// P-1101: the client stand-in keeps every schema working, with `.openapi(...)` a no-op.
describe('the client zod (zod-client.ts)', () => {
  test('.openapi(name) and .openapi(metadata) return a schema that parses as before', () => {
    const schema = z.object({ id: z.string().openapi({ description: 'An id' }) }).openapi('Thing');
    expect(schema.parse({ id: 'a' })).toEqual({ id: 'a' });
    expect(schema.safeParse({ id: 1 }).success).toBe(false);
  });

  test('a param schema keeps its checks', () => {
    const param = z
      .string()
      .uuid()
      .openapi({ param: { name: 'id', in: 'path' } });
    expect(param.safeParse('not-a-uuid').success).toBe(false);
  });
});
