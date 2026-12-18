import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AdminGroupDetailSchema,
  AdminGroupRowSchema,
  AdminGroupsPageSchema,
  GroupCardSchema,
  GroupDetailSchema,
  GroupsPageSchema,
} from '@1minitman/contracts';
import { sampleOf } from './contract-sample.test-support';

// P-0642: the fake stores' answers are built from the contract, so each sample must pass its own
// schema; a schema the sampler cannot fill says so instead of answering something invalid.

describe('sampleOf', () => {
  test('every group schema the fake stores answer with accepts its own sample', () => {
    for (const schema of [
      AdminGroupDetailSchema,
      AdminGroupRowSchema,
      AdminGroupsPageSchema,
      GroupCardSchema,
      GroupDetailSchema,
      GroupsPageSchema,
    ]) {
      const result = schema.safeParse(sampleOf(schema));
      expect(result.error?.issues ?? []).toEqual([]);
    }
  });

  test('bounds come from the checks: minimums, an enum-keyed record has every key', () => {
    expect(
      sampleOf(
        z.object({
          n: z.number().int().min(2).max(9),
          positive: z.number().positive(),
          name: z.string().min(3),
          list: z.array(z.uuid()).min(1),
          when: z.iso.datetime(),
          maybe: z.string().nullable(),
          left: z.string().optional(),
          counts: z.record(z.enum(['a', 'b']), z.number().int()),
        }),
      ),
    ).toEqual({
      n: 2,
      positive: 1,
      name: 'xxx',
      list: ['00000000-0000-4000-8000-000000000000'],
      when: '2026-01-01T00:00:00.000Z',
      maybe: null,
      counts: { a: 0, b: 0 },
    });
  });

  test('wrappers sample their inner schema; a union and a literal take their first member', () => {
    expect(
      sampleOf(
        z.object({
          given: z.number().int().min(3).default(5),
          fixed: z.string().min(1).readonly(),
          piped: z
            .string()
            .min(2)
            .transform((text) => text.length),
          later: z.lazy(() => z.boolean()),
          either: z.union([z.literal('one'), z.number()]),
          kind: z.literal('group'),
          alone: z.uuid().optional(),
        }),
      ) as unknown, // `piped` is its input sample: a pipe is sampled before its transform
    ).toEqual({ given: 3, fixed: 'x', piped: 'xx', later: false, either: 'one', kind: 'group' });
    expect(sampleOf(z.string().optional())).toBeUndefined();
  });

  test('a schema it cannot sample throws, naming what to give', () => {
    expect(() => sampleOf(z.string().regex(/^k\./))).toThrow('pattern string');
    expect(() => sampleOf(z.bigint())).toThrow('no sample for a bigint schema');
  });
});
