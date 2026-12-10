import type { z } from 'zod';
import { SCREENS } from './screens';
import { EVENT_NAME_PATTERN, type CatalogueEntry } from './catalogue';

/*
 * The CI checks of MOD-18 §3.5 governance steps 4 and 5, as functions over a catalogue, so the
 * test suite runs them on the real catalogue and proves each one on a broken one.
 */

const SCREEN_ACTION = /^[a-z0-9]+(\.[a-z0-9_]+)+$/;
const DOMAIN_ACTION = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;
const SNAKE = /^[a-z0-9]+(_[a-z0-9]+)*$/;

type Def = { type: string; [key: string]: unknown };
const defOf = (schema: z.ZodType) => (schema as unknown as { _zod: { def: Def } })._zod.def;

/**
 * What breaks governance step 4 in a property schema: an object that accepts unknown keys, a
 * string without a maximum length, or a type that is not an enum, boolean, count or bounded id.
 */
export const propertyProblems = (schema: z.ZodType, path = 'properties'): string[] => {
  const def = defOf(schema);
  switch (def.type) {
    case 'object': {
      const closed =
        def.catchall !== undefined && defOf(def.catchall as z.ZodType).type === 'never';
      const inner = Object.entries(def.shape as Record<string, z.ZodType>).flatMap(([key, value]) =>
        propertyProblems(value, `${path}.${key}`),
      );
      return closed ? inner : [`${path} accepts unknown keys`, ...inner];
    }
    case 'string':
      return (schema as z.ZodString).maxLength === null ? [`${path} is an unbounded string`] : [];
    case 'optional':
    case 'nullable':
      return propertyProblems(def.innerType as z.ZodType, path);
    case 'array':
      return propertyProblems(def.element as z.ZodType, `${path}[]`);
    case 'enum':
    case 'literal':
    case 'boolean':
    case 'number':
      return [];
    default:
      return [`${path} has type ${def.type}, which is not allowed`];
  }
};

/** Every governance-step-5 problem in a catalogue; empty when the catalogue is sound. */
export const catalogueProblems = (catalogue: readonly CatalogueEntry[]): string[] => {
  const problems: string[] = [];
  const codes = new Set<string>(
    SCREENS.flatMap((screen) => (screen.code === null ? [] : [screen.code])),
  );
  const seen = new Set<string>();
  for (const entry of catalogue) {
    const { name } = entry;
    if (seen.has(name)) problems.push(`${name} is registered twice`);
    seen.add(name);
    if (!EVENT_NAME_PATTERN.test(name)) problems.push(`${name} does not match the name pattern`);
    if (entry.surface === 'mobile' || entry.surface === 'web_app') {
      const code = name.split('.')[0] ?? '';
      if (!SCREEN_ACTION.test(name)) problems.push(`${name} is not screen.action`);
      if (entry.screen_code !== code) problems.push(`${name} has screen_code ${entry.screen_code}`);
      if (!codes.has(code)) problems.push(`${name} names a screen that is not in the registry`);
    } else {
      if (entry.screen_code !== null) problems.push(`${name} is not a screen event`);
      const shape = entry.surface === 'api' ? DOMAIN_ACTION : SNAKE;
      if (!shape.test(name)) problems.push(`${name} does not follow the ${entry.surface} naming`);
    }
    const counted = entry.destinations.includes('counted');
    if (counted !== (entry.surface === 'site_server') || entry.destinations.length === 0)
      problems.push(`${name} has the wrong destinations`);
    const { status } = entry;
    if (status.state === 'deprecated') {
      const next = catalogue.find((other) => other.name === status.replaced_by);
      if (next?.status.state !== 'active') problems.push(`${name} is replaced by no active name`);
    }
    problems.push(...propertyProblems(entry.properties, `${name} properties`));
  }
  return problems;
};

/**
 * Backticked names in a plan's tables that start with a registry screen code. Prose is skipped:
 * a plan may name a rejected proposal there (MOD-18 §3.5 names `h6.appeal.send`).
 */
export const screenEventNamesIn = (text: string): string[] => {
  const codes = new Set<string>(
    SCREENS.flatMap((screen) => (screen.code === null ? [] : [screen.code])),
  );
  const rows = text
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .join('\n');
  const names = [...rows.matchAll(/`([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)`/g)].map((m) => m[1] ?? '');
  return [...new Set(names.filter((name) => codes.has(name.split('.')[0] ?? '')))];
};
