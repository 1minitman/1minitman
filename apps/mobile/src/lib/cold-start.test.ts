import {
  hrefOf,
  isPublicRoute,
  keepPendingLink,
  resetColdStartForTest,
  takePendingLink,
} from './cold-start';

// P-1045 (TRX-821): what a link that starts the app may leave for after the start-up.
afterEach(() => resetColdStartForTest());

test('an in-app path is kept once; the second take is empty', () => {
  keepPendingLink('/chat/0190f0f0-0000-7000-8000-0000000000a1');
  expect(takePendingLink()).toBe('/chat/0190f0f0-0000-7000-8000-0000000000a1');
  expect(takePendingLink()).toBeNull();
});

test.each(['//evil.example.test/x', 'https://evil.example.test', 'oneminitman://chat/x', '/'])(
  'never kept: %s',
  (href) => {
    keepPendingLink(href);
    expect(takePendingLink()).toBeNull();
  },
);

test('the route as an href: its path and its own params', () => {
  expect(hrefOf('/spec/abc', { tab: 'likes' })).toBe('/spec/abc?tab=likes');
  expect(hrefOf('/billing', {})).toBe('/billing');
  expect(hrefOf('/x', { a: ['1', '2'], b: undefined })).toBe('/x?a=1&a=2');
  // The route's own segment param is in the path already (reviewer, #1039).
  expect(hrefOf('/chat/c1', { id: 'c1', from: 'n1' })).toBe('/chat/c1?from=n1');
});

test('a signed-out device may show the entry, the language list, sign-in and set-up only', () => {
  expect(isPublicRoute('/', [])).toBe(true);
  expect(isPublicRoute('/language', ['language'])).toBe(true);
  // P-1433: AS4 outlives the session its deletion revoked.
  expect(isPublicRoute('/deletion-set', ['deletion-set'])).toBe(true);
  expect(isPublicRoute('/sign-in', ['(auth)', 'sign-in'])).toBe(true);
  expect(isPublicRoute('/name', ['(onboarding)', 'name'])).toBe(true);
  // P-1111: LG1–LG3, which A5 opens before sign-up; nothing else under the folder.
  for (const kind of ['terms', 'privacy', 'guidelines']) {
    expect(isPublicRoute(`/legal/${kind}`, ['legal', '[kind]'])).toBe(true);
  }
  expect(isPublicRoute('/legal/other', ['legal', '[kind]'])).toBe(false);
  expect(isPublicRoute('/billing', ['billing'])).toBe(false);
  expect(isPublicRoute('/specs', ['(tabs)', 'specs'])).toBe(false);
});
