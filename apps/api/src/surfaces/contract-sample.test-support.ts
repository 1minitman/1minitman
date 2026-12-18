import type { z } from 'zod';

/**
 * A minimal value a contract schema accepts, built from the schema itself (P-0642). A fake store
 * answers `{ ...sampleOf(Schema), ...the fields its test asserts }`: a field the contract adds is
 * filled here, so the fixture cannot fall behind its schema again (the 205 baseline entries of
 * P-0616 were fake stores answering partial groups).
 *
 * Minimal means: nullable is null, optional is left out, a default is its inner sample, an array
 * is as short as its minimum allows, a number is its minimum or 0, a string is the shortest its
 * format and length allow, an enum and a union take their first member, and a record keyed by an
 * enum has every key (zod requires it), and a pipe gives its input's sample (response schemas
 * carry no transforms). A schema kind it cannot sample throws, naming the kind,
 * rather than guessing.
 */
export const sampleOf = <T extends z.ZodType>(schema: T): z.output<T> =>
  sample(schema as unknown as Node) as z.output<T>;

interface Check {
  _zod: { def: { check: string; value?: number; inclusive?: boolean; minimum?: number } };
}

interface Node {
  _zod: { def: Record<string, unknown> & { type: string; checks?: Check[] } };
}

/**
 * A schema's lower bound from its checks (`min`, `gte`, `gt`, `min_length`). Read from the
 * definition: zod fills `_zod.bag` only once a schema has parsed something.
 */
const lowerBound = (def: Node['_zod']['def']): number => {
  let low = 0;
  for (const { _zod } of def.checks ?? []) {
    const check = _zod.def;
    if (check.check === 'greater_than' && typeof check.value === 'number') {
      low = Math.max(low, check.inclusive ? check.value : check.value + 1);
    }
    if (check.check === 'min_length' && typeof check.minimum === 'number') {
      low = Math.max(low, check.minimum);
    }
  }
  return low;
};

const hasPattern = (def: Node['_zod']['def']): boolean =>
  (def.checks ?? []).some(({ _zod }) => _zod.def.check === 'string_format');

const FORMAT_SAMPLES: Record<string, string> = {
  uuid: '00000000-0000-4000-8000-000000000000',
  guid: '00000000-0000-4000-8000-000000000000',
  datetime: '2026-01-01T00:00:00.000Z',
  date: '2026-01-01',
  time: '00:00:00',
  email: 'sample@example.test',
  url: 'https://example.test',
};

const sample = (node: Node): unknown => {
  const { def } = node._zod;
  switch (def.type) {
    case 'object': {
      const shape = def.shape as Record<string, Node>;
      const out: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(shape)) {
        if (field._zod.def.type === 'optional') continue;
        out[key] = sample(field);
      }
      return out;
    }
    case 'nullable':
      return null;
    case 'optional':
      return undefined;
    case 'default':
    case 'prefault':
    case 'readonly':
    case 'catch':
    case 'nonoptional':
      return sample(def.innerType as Node);
    case 'pipe':
      return sample(def.in as Node);
    case 'lazy':
      return sample((def.getter as () => Node)());
    case 'array':
      return Array.from({ length: lowerBound(def) }, () => sample(def.element as Node));
    case 'record': {
      const key = def.keyType as Node;
      if (key._zod.def.type !== 'enum') return {};
      const keys = Object.values(key._zod.def.entries as Record<string, string>);
      return Object.fromEntries(keys.map((k) => [k, sample(def.valueType as Node)]));
    }
    case 'enum':
      return Object.values(def.entries as Record<string, string>)[0];
    case 'literal':
      return (def.values as unknown[])[0];
    case 'union':
      return sample((def.options as Node[])[0]!);
    case 'boolean':
      return false;
    case 'number':
    case 'int':
      return lowerBound(def);
    case 'string': {
      const format = typeof def.format === 'string' ? def.format : undefined;
      if (format && format in FORMAT_SAMPLES) return FORMAT_SAMPLES[format];
      if (format || hasPattern(def)) {
        throw new Error(
          `sampleOf: no sample for a ${format ?? 'pattern'} string; give it in the fixture`,
        );
      }
      return 'x'.repeat(lowerBound(def));
    }
    default:
      throw new Error(`sampleOf: no sample for a ${def.type} schema; give it in the fixture`);
  }
};
