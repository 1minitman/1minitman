/**
 * P-1045 (TRX-821; MOD-11 "Signed out → sign in then continue"): a link that starts the app opens
 * its screen only after the entry route has run the start-up (config, version gate, maintenance,
 * the session). Until then the root layout sends every other route to the entry and keeps where
 * the link pointed; the entry, or the end of sign-in, continues there for a signed-in member.
 * In memory only: a link is kept for this launch, never written down.
 */
let started = false;
let pending: string | null = null;

/** The entry route ran the start-up. */
export const markStarted = () => {
  started = true;
};
export const hasStarted = () => started;

/** Only an in-app path made by the router (never a URL, never `//host`). */
const isAppPath = (href: string) => href.startsWith('/') && !href.startsWith('//');

export const keepPendingLink = (href: string) => {
  pending = isAppPath(href) && href !== '/' ? href : null;
};
/** Where a link pointed, once: the second call answers null. */
export const takePendingLink = (): string | null => {
  const href = pending;
  pending = null;
  return href;
};

/** The route as an in-app href: its path and its own params, in order. */
export const hrefOf = (pathname: string, params: Record<string, string | string[] | undefined>) => {
  const query = new URLSearchParams();
  // The route's own segments (`/chat/[id]`'s id) are in the path already (reviewer, #1039).
  const segments = new Set(pathname.split('/').filter(Boolean));
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && segments.has(value)) continue;
    if (typeof value === 'string') query.append(key, value);
    else if (Array.isArray(value)) value.forEach((item) => query.append(key, item));
  }
  const text = query.toString();
  return text ? `${pathname}?${text}` : pathname;
};

/** Route groups and screens a signed-out device may show. */
const PUBLIC_GROUPS = new Set(['(auth)', '(onboarding)']);
// P-1111: the legal documents A5 links before sign-up (`GET /v1/legal/{kind}` needs no session).
const PUBLIC_PATHS = new Set([
  '/',
  '/language',
  '/legal/terms',
  '/legal/privacy',
  '/legal/guidelines',
  // P-1433: AS4. Setting a deletion revokes every session, so the session ends on this device
  // while AS4 is shown; it stays until Close.
  '/deletion-set',
]);
export const isPublicRoute = (pathname: string, segments: readonly string[]) =>
  PUBLIC_PATHS.has(pathname) || PUBLIC_GROUPS.has(segments[0] ?? '');

/** Test-only: a fresh launch. */
export const resetColdStartForTest = () => {
  started = false;
  pending = null;
};
