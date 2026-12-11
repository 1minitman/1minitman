import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  EVENT_CATALOGUE,
  eventEntry,
  isEventName,
  type CatalogueEntry,
  type EventName,
} from './catalogue';
import { catalogueProblems, propertyProblems, screenEventNamesIn } from './governance';
import { SCREENS } from './screens';
import { ACTION_EVENTS, WEBSITE_EVENTS } from './sources';

const entry = (name: string, change: Partial<CatalogueEntry> = {}): CatalogueEntry => ({
  ...eventEntry('d1.reaction.like'),
  ...change,
  name: name as EventName,
});

describe('the screen registry', () => {
  test('holds the 154 screens of master plan §6.1', () => {
    expect(SCREENS).toHaveLength(154);
  });

  test('every code is unique; the second C1 and P1 have none (GAP-MOD18-15)', () => {
    const codes = SCREENS.flatMap((screen) => (screen.code === null ? [] : [screen.code]));
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).toHaveLength(152);
    const uncoded = SCREENS.filter((screen) => screen.code === null).map((s) => s.note);
    expect(uncoded).toEqual(['loader and skeleton', 'Sign in with your phone']);
  });

  test('a code is the id in lower case without "·"', () => {
    expect(SCREENS.find((screen) => screen.id === 'D1·F')?.code).toBe('d1f');
    expect(SCREENS.find((screen) => screen.note === 'Your birthday')?.code).toBe('c1');
    expect(SCREENS.find((screen) => screen.note === 'Lifestyle')?.code).toBe('p1');
  });
});

describe('the catalogue', () => {
  test('passes every governance check', () => {
    expect(catalogueProblems(EVENT_CATALOGUE)).toEqual([]);
  });

  test('has view and error for each coded screen, the named events and the website', () => {
    expect(EVENT_CATALOGUE).toHaveLength(152 * 2 + ACTION_EVENTS.length + 1 + 41);
    expect(ACTION_EVENTS).toHaveLength(127);
    expect(WEBSITE_EVENTS).toHaveLength(41);
  });

  test('the sourced names are there', () => {
    for (const name of ['d1.reaction.like', 'pm8.prompt.save', 'd1.deck.view', 'd8.view'])
      expect(isEventName(name)).toBe(true);
    expect(isEventName('trial.refused_duplicate')).toBe(true);
    expect(isEventName('language_switch')).toBe(true);
    expect(isEventName('banner_dismissed')).toBe(true);
  });

  test('an unregistered or retired name is not', () => {
    expect(isEventName('h6.appeal.send')).toBe(false);
    expect(isEventName('c1.complete')).toBe(false);
    expect(isEventName('')).toBe(false);
  });

  test('a standard event carries its screen and owner', () => {
    expect(eventEntry('d1f.view')).toMatchObject({
      surface: 'mobile',
      screen_code: 'd1f',
      screen_id: 'D1·F',
      owner: 'MOD-07',
      destinations: ['api'],
      since: null,
      status: { state: 'active' },
    });
  });

  test('a named event keeps its plan owner and cites its endpoint when a plan names one', () => {
    expect(eventEntry('h6.appeal.submit').owner).toBe('MOD-09');
    expect(eventEntry('d1.reaction.like').trigger).toMatch(/^Sent with `POST \/v1\/reactions`/);
  });

  test('website events: client to PostHog, server counted; the server event to the API', () => {
    expect(eventEntry('page_view')).toMatchObject({
      surface: 'site_client',
      destinations: ['posthog'],
    });
    expect(eventEntry('store_redirect')).toMatchObject({
      surface: 'site_server',
      destinations: ['counted'],
    });
    expect(eventEntry('help_search').owner).toBe('MOD-14');
    expect(eventEntry('banner_dismissed').owner).toBe('MOD-02');
    expect(eventEntry('trial.refused_duplicate')).toMatchObject({
      surface: 'api',
      owner: 'MOD-10',
    });
  });

  test('properties are closed and empty to start', () => {
    const { properties } = eventEntry('d9.message.send');
    expect(properties.safeParse({}).success).toBe(true);
    expect(properties.safeParse({ body: 'hello' }).success).toBe(false);
  });
});

describe('each governance check catches its fault', () => {
  const sound = eventEntry('d1.reaction.like');

  test('a duplicate name', () => {
    expect(catalogueProblems([sound, sound])).toEqual(['d1.reaction.like is registered twice']);
  });

  test('a name outside the pattern', () => {
    expect(catalogueProblems([entry('d1.Reaction')])).toContain(
      'd1.Reaction does not match the name pattern',
    );
    expect(catalogueProblems([entry(`d1.${'a'.repeat(80)}`)])[0]).toMatch(/name pattern/);
  });

  test('a screen event that is not screen.action, or names no registry screen', () => {
    expect(catalogueProblems([entry('d1', { screen_code: 'd1' as never })])).toEqual([
      'd1 is not screen.action',
    ]);
    expect(catalogueProblems([entry('zz9.tap', { screen_code: 'zz9' as never })])).toEqual([
      'zz9.tap names a screen that is not in the registry',
    ]);
    expect(catalogueProblems([entry('d2.status.set')])).toEqual([
      'd2.status.set has screen_code d1',
    ]);
  });

  test('a website or server name in the wrong shape', () => {
    const site = { surface: 'site_client', screen_code: null, destinations: ['posthog'] } as const;
    expect(catalogueProblems([entry('page.view', site)])).toEqual([
      'page.view does not follow the site_client naming',
    ]);
    expect(catalogueProblems([entry('page_view', { ...site, screen_code: 'd1' })])).toEqual([
      'page_view is not a screen event',
    ]);
    const api = { surface: 'api', screen_code: null } as const;
    expect(catalogueProblems([entry('refused', api)])).toEqual([
      'refused does not follow the api naming',
    ]);
  });

  test('destinations: counted only for server-side website events, never none', () => {
    expect(catalogueProblems([entry('d1.reaction.like', { destinations: ['counted'] })])).toEqual([
      'd1.reaction.like has the wrong destinations',
    ]);
    expect(catalogueProblems([entry('d1.reaction.like', { destinations: [] })])).toEqual([
      'd1.reaction.like has the wrong destinations',
    ]);
    const server = { surface: 'site_server', screen_code: null, destinations: ['api'] } as const;
    expect(catalogueProblems([entry('qr_scan', server)])).toEqual([
      'qr_scan has the wrong destinations',
    ]);
  });

  test('a deprecated name must point at an active one', () => {
    const old = entry('d1.reaction.old', {
      status: { state: 'deprecated', replaced_by: 'd1.reaction.like' },
    });
    expect(catalogueProblems([old, sound])).toEqual([]);
    const loop = entry('d1.reaction.old', {
      status: { state: 'deprecated', replaced_by: 'd1.reaction.none' as EventName },
    });
    expect(catalogueProblems([loop])).toEqual(['d1.reaction.old is replaced by no active name']);
  });

  test('a property schema that is open or holds an unbounded string', () => {
    const open = entry('d1.reaction.like', { properties: z.object({ kind: z.enum(['a']) }) });
    expect(catalogueProblems([open])).toEqual(['d1.reaction.like properties accepts unknown keys']);
  });
});

describe('property rules (governance step 4)', () => {
  test('enums, booleans, counts and bounded ids pass, also optional, nullable and in lists', () => {
    const schema = z.strictObject({
      kind: z.enum(['like', 'pass']),
      first: z.boolean(),
      count: z.number().int(),
      tab: z.literal('deck').optional(),
      option_id: z.string().max(64).nullable(),
      tags: z.array(z.string().max(32)),
      nested: z.strictObject({ n: z.number() }),
    });
    expect(propertyProblems(schema)).toEqual([]);
  });

  test('free text, an open object and other types are refused', () => {
    const schema = z.strictObject({
      body: z.string(),
      notes: z.array(z.string()),
      extra: z.object({ a: z.boolean() }),
      when: z.date(),
    });
    expect(propertyProblems(schema)).toEqual([
      'properties.body is an unbounded string',
      'properties.notes[] is an unbounded string',
      'properties.extra accepts unknown keys',
      'properties.when has type date, which is not allowed',
    ]);
  });
});

describe('module plans name only registered events (governance step 5)', () => {
  const dir = new URL('../../../../docs/execution/', import.meta.url);
  const plans = readdirSync(dir).filter((file) => /^1MM-EXE-MOD-\d\d-.*\.md$/.test(file));

  test('every plan is read', () => {
    expect(plans.length).toBeGreaterThanOrEqual(20);
  });

  test.each(plans)('%s', (file) => {
    const names = screenEventNamesIn(readFileSync(new URL(file, dir), 'utf8'));
    expect(names.filter((name) => !isEventName(name))).toEqual([]);
  });

  test('the scan finds screen-coded names in table rows and ignores other dotted names', () => {
    const text = [
      '| `POST /v1/reactions` | `d1.reaction.like`, `x9.view`, `discovery.rewind`, `d1` |',
      'Prose may name `h6.appeal.send`, which is not registered.',
    ].join('\n');
    expect(screenEventNamesIn(text)).toEqual(['d1.reaction.like']);
  });
});
