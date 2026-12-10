import { z } from 'zod';
import { SCREENS } from './screens';
import { ACTION_EVENTS, SERVER_EVENTS, WEBSITE_EVENTS } from './sources';
import type { ModuleId } from './modules';

/*
 * The event catalogue of MOD-18 §3.5 (ruling R17; MOD-18-API-01). One typed registry, exported to
 * every app; `POST /v1/events` uses it as its allow-list (governance step 6). Clients call `track()`
 * with an `EventName`, so a name that is not registered does not compile (governance step 2).
 */

/** The regex of `analytics_events.event_name` [SQL]. */
export const EVENT_NAME_PATTERN = /^[a-z0-9_.]{2,80}$/;

export const EVENT_SURFACES = ['mobile', 'web_app', 'site_client', 'site_server', 'api'] as const;
export type EventSurface = (typeof EVENT_SURFACES)[number];

/**
 * Where an event goes: `api` is our `analytics_events`, `posthog` is PostHog, `counted` is a
 * server-side website event counted from its own table, never sent (GAP-MOD18-17).
 */
export const EVENT_DESTINATIONS = ['api', 'posthog', 'counted'] as const;
export type EventDestination = (typeof EVENT_DESTINATIONS)[number];

/** Standard events made for every screen (governance step 1); `complete` is added per screen. */
export const STANDARD_EVENT_KINDS = ['view', 'error'] as const;
export type StandardEventKind = (typeof STANDARD_EVENT_KINDS)[number];

type Screen = (typeof SCREENS)[number];
export type ScreenCode = Exclude<Screen['code'], null>;
export type StandardEventName = `${ScreenCode}.${StandardEventKind}`;
export type ActionEventName = (typeof ACTION_EVENTS)[number]['name'];
export type ServerEventName = (typeof SERVER_EVENTS)[number]['name'];
export type WebsiteEventName = (typeof WEBSITE_EVENTS)[number]['name'];
export type EventName = StandardEventName | ActionEventName | ServerEventName | WebsiteEventName;

export type EventStatus =
  { readonly state: 'active' } | { readonly state: 'deprecated'; readonly replaced_by: EventName };

export type CatalogueEntry = {
  readonly name: EventName;
  readonly surface: EventSurface;
  /** Lower-case screen code as used in the name; null for website and server events. */
  readonly screen_code: ScreenCode | null;
  /** The canonical screen id ([INV]), for example `D1·F`. */
  readonly screen_id: string | null;
  readonly owner: ModuleId;
  /** When it fires; null until the owning module sets it (GAP-MOD18-16). */
  readonly trigger: string | null;
  /** Closed: unknown keys are rejected. Only enums, booleans, counts and catalogue ids. */
  readonly properties: z.ZodType;
  readonly destinations: readonly EventDestination[];
  /** App or site version that first sends it; null until a release sends it (GAP-MOD18-16). */
  readonly since: string | null;
  readonly status: EventStatus;
};

/** Every entry starts with no properties; the owning module adds them with the sending code. */
const noProperties = () => z.strictObject({});

const STANDARD_TRIGGERS: Record<StandardEventKind, string> = {
  view: 'The screen is shown.',
  error: 'The screen shows an error.',
};

const screenOf = (code: string) => SCREENS.find((screen) => screen.code === code);

const standardEntries = (): CatalogueEntry[] =>
  SCREENS.flatMap((screen) =>
    screen.code === null
      ? []
      : STANDARD_EVENT_KINDS.map((kind) => ({
          name: `${screen.code}.${kind}` as EventName,
          surface: 'mobile' as const,
          screen_code: screen.code,
          screen_id: screen.id,
          owner: screen.owner,
          trigger: STANDARD_TRIGGERS[kind],
          properties: noProperties(),
          destinations: ['api'] as const,
          since: null,
          status: { state: 'active' } as const,
        })),
  );

const actionEntries = (): CatalogueEntry[] =>
  ACTION_EVENTS.map((event) => {
    const code = event.name.split('.')[0] ?? '';
    return {
      name: event.name,
      surface: 'mobile',
      screen_code: (screenOf(code)?.code ?? null) as ScreenCode | null,
      screen_id: screenOf(code)?.id ?? null,
      owner: event.owner,
      trigger: event.trigger,
      properties: noProperties(),
      destinations: ['api'],
      since: null,
      status: { state: 'active' },
    };
  });

const serverEntries = (): CatalogueEntry[] =>
  SERVER_EVENTS.map((event) => ({
    name: event.name,
    surface: 'api',
    screen_code: null,
    screen_id: null,
    owner: event.owner,
    trigger: event.trigger,
    properties: noProperties(),
    destinations: ['api'],
    since: null,
    status: { state: 'active' },
  }));

const websiteEntries = (): CatalogueEntry[] =>
  WEBSITE_EVENTS.map((event) => ({
    name: event.name,
    surface: event.surface,
    screen_code: null,
    screen_id: null,
    owner: event.owner,
    trigger: null,
    properties: noProperties(),
    destinations: event.surface === 'site_client' ? ['posthog'] : ['counted'],
    since: null,
    status: { state: 'active' },
  }));

/** The whole catalogue, one entry per name. */
export const EVENT_CATALOGUE: readonly CatalogueEntry[] = [
  ...standardEntries(),
  ...actionEntries(),
  ...serverEntries(),
  ...websiteEntries(),
];

const BY_NAME = new Map<string, CatalogueEntry>(
  EVENT_CATALOGUE.map((entry) => [entry.name, entry]),
);

/** True when the name is registered (the allow-list of `POST /v1/events`, governance step 6). */
export const isEventName = (name: string): name is EventName => BY_NAME.has(name);

/** The entry for a registered name. */
export const eventEntry = (name: EventName): CatalogueEntry => BY_NAME.get(name) as CatalogueEntry;
