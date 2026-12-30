import type * as ReactQuery from '@tanstack/react-query';
import type * as Timers from 'timers';

// Reanimated runs its animations on a native thread that does not exist under Jest. With the
// library's resolver (jest.config.js) its JavaScript stand-in runs instead, so an animation can
// be advanced with fake timers; this adds its matchers.
jest.requireActual<{ setUpTests: () => void }>('react-native-reanimated').setUpTests();

// P-1227 (TRX-1001): every query client a test file builds is cleared when the file ends. Each
// query or mutation left in a client's cache holds a real timer for its garbage collection
// (TanStack Query's `gcTime`, five minutes), and those timers kept Jest's workers alive after
// their last file, so Jest force-exited them. Clearing the client destroys its queries and
// mutations, which stops their timers, as the library's own teardown does.
const mockQueryClients = new Set<ReactQuery.QueryClient>();
jest.mock('@tanstack/react-query', () => {
  const actual = jest.requireActual<typeof ReactQuery>('@tanstack/react-query');
  class QueryClient extends actual.QueryClient {
    constructor(...args: ConstructorParameters<typeof actual.QueryClient>) {
      super(...args);
      mockQueryClients.add(this);
    }
  }
  return { __esModule: true, ...actual, QueryClient };
});
afterAll(() => {
  // The library's own `clear`, not the client's: a test may have stood in for that method.
  for (const client of mockQueryClients) {
    (Object.getPrototypeOf(client) as ReactQuery.QueryClient).clear.call(client);
  }
  mockQueryClients.clear();
});

// P-1278 (TRX-1052): the last test's own work runs before its file ends. Two libraries post work
// on a real 0 ms timer: Reanimated's Jest stand-in runs its UI-thread jobs (starting and stopping
// the mapper behind each `useAnimatedStyle`) on a frame timer, and TanStack Query delivers its
// batched notifications on the next tick. Testing Library unmounts the last test's screen in its
// own `afterEach`, after the test's last await, so the mapper stop (and the clear above) posted
// work that was still queued when the file ended. Waiting one turn of the timer queue, with Node's
// own timer so a test left on fake timers cannot hold it, lets that work run inside the file.
afterAll(async () => {
  const { setTimeout: nodeTimeout } = jest.requireActual<typeof Timers>('timers');
  await new Promise<void>((resolve) => nodeTimeout(resolve, 0));
});
