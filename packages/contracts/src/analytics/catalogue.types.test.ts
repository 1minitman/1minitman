import { expect, test } from 'bun:test';
import type { EventName } from './catalogue';

/** What a client's `track()` accepts: only a registered name (governance step 2). */
const track = (name: EventName) => name;

// Type-checked by `pnpm typecheck`: a registered name compiles, an unregistered one does not. If an
// unregistered name ever compiled, the unused `@ts-expect-error` would fail the type-check.
test('an unregistered name does not compile', () => {
  expect(track('d1.reaction.like')).toBe('d1.reaction.like');
  expect(track('d1f.view')).toBe('d1f.view');
  expect(track('page_view')).toBe('page_view');
  // @ts-expect-error not registered
  track('d1.reaction.love');
  // @ts-expect-error the second C1 has no code yet (GAP-MOD18-15)
  track('c1.loader.view');
  // @ts-expect-error `complete` is added per screen by its owning module (GAP-MOD18-16)
  track('d1.complete');
});
