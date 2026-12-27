// The user-agent family of a request, for `api_request_ip_rollups.user_agent_family`, the
// API's samples and, through the worker's `edge.import` (P-1121), `edge_security_events`; shared
// here so the two sides classify alike. It was
// `apps/api/src/platform/observability/user-agent.ts`, which re-exports it. For the rollups and
// samples (MOD-17-API-01, P-0772; TRX-547; the 0001 column comment "(e.g. okhttp, Safari, curl)";
// coordinator rulings of 21 Dec 2026). The family is the client stack (a script against an app),
// not the member's platform, which `X-Client-Platform` carries. The header is untrusted input:
// only its first `UA_INSPECT_MAX` characters are read, with plain token checks in a fixed order and
// no regular expression (CodeQL's ReDoS rule). The list is closed: anything else is `other`.

/** How much of the header is inspected. */
export const UA_INSPECT_MAX = 512;

/** The families, in the order they are checked: the first whose token appears wins. */
export const USER_AGENT_FAMILIES = [
  'okhttp',
  'Dart',
  'CFNetwork',
  'Edge',
  'Chrome',
  'Firefox',
  'Safari',
  'curl',
  'python-requests',
  'Go-http-client',
  'bot',
] as const;

/** No header at all (the column default). */
export const UNKNOWN_USER_AGENT_FAMILY = 'unknown';
/** A header that names none of the families. */
export const OTHER_USER_AGENT_FAMILY = 'other';

/**
 * Each family's tokens, case-insensitive. Order matters: Edge and Chrome both say "Chrome" and
 * "Safari", and Chrome says "Safari", so the more specific family is checked first.
 */
const CHECKS: readonly [family: (typeof USER_AGENT_FAMILIES)[number], tokens: readonly string[]][] =
  [
    ['okhttp', ['okhttp/']],
    ['Dart', ['dart/', 'dart:io']],
    ['CFNetwork', ['cfnetwork/']],
    ['Edge', ['edg/', 'edge/', 'edga/', 'edgios/']],
    ['Chrome', ['chrome/', 'crios/', 'chromium/']],
    ['Firefox', ['firefox/', 'fxios/']],
    ['Safari', ['safari/']],
    ['curl', ['curl/']],
    ['python-requests', ['python-requests/', 'python-urllib/', 'aiohttp/', 'httpx/']],
    ['Go-http-client', ['go-http-client/']],
    ['bot', ['bot', 'crawler', 'spider', 'slurp']],
  ];

export const userAgentFamily = (header: string | undefined | null): string => {
  if (header === undefined || header === null || header.trim() === '') {
    return UNKNOWN_USER_AGENT_FAMILY;
  }
  const text = header.slice(0, UA_INSPECT_MAX).toLowerCase();
  for (const [family, tokens] of CHECKS) {
    if (tokens.some((token) => text.includes(token))) return family;
  }
  return OTHER_USER_AGENT_FAMILY;
};
