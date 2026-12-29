import type * as ReactQuery from '@tanstack/react-query';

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
