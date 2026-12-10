import createClient, { type ClientOptions, type Middleware } from 'openapi-fetch';
import type { paths as AdminPaths } from './generated/admin';
import type { paths as MemberPaths } from './generated/member';
import type { paths as PublicPaths } from './generated/public';
import { WEB_SESSION_HEADERS } from './schemas/headers';

/** The platforms the API accepts in `X-Client-Platform` (GAP-MOD00-39 (b)). */
export const CLIENT_PLATFORMS = ['ios', 'android', 'web', 'unknown'] as const;
export type ClientPlatform = (typeof CLIENT_PLATFORMS)[number];

/** Which client is calling, for the API's request metrics. */
export interface ClientIdentity {
  platform: ClientPlatform;
  /** The client's own version. Sent only when it is a semantic version; the API stores null otherwise. */
  version?: string;
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** The `X-Client-Platform` and `X-Client-Version` request headers for a client. */
export const clientIdentityHeaders = (client: ClientIdentity): Record<string, string> => ({
  'X-Client-Platform': client.platform,
  ...(client.version !== undefined && SEMVER.test(client.version)
    ? { 'X-Client-Version': client.version }
    : {}),
});

export type ApiClientOptions = ClientOptions & {
  /** Adds the client identity headers to every request. */
  client?: ClientIdentity;
};

const withIdentity = <T extends { use: (middleware: Middleware) => void }>(
  api: T,
  client: ClientIdentity | undefined,
): T => {
  if (client) {
    const headers = clientIdentityHeaders(client);
    api.use({
      onRequest: ({ request }) => {
        for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
        return request;
      },
    });
  }
  return api;
};

/**
 * Typed clients, one per API surface. `baseUrl` is the API origin
 * (for example http://localhost:4000); paths already carry their /v1 prefix.
 * Types come from the OpenAPI documents: run `pnpm contracts:generate` after changing a route.
 */
export const createMemberClient = ({
  client,
  webSession,
  ...options
}: ApiClientOptions & {
  /** The billing web app: the refresh token stays in its HttpOnly cookie (MOD-03-API-09). */
  webSession?: boolean;
}) => {
  const api = withIdentity(
    createClient<MemberPaths>(webSession ? { credentials: 'include', ...options } : options),
    client,
  );
  if (webSession) {
    api.use({
      onRequest: ({ request }) => {
        for (const [name, value] of Object.entries(WEB_SESSION_HEADERS)) {
          request.headers.set(name, value);
        }
        return request;
      },
    });
  }
  return api;
};
export const createPublicClient = ({ client, ...options }: ApiClientOptions) =>
  withIdentity(createClient<PublicPaths>(options), client);
/** The admin console signs in with an HttpOnly cookie, so requests always send credentials. */
export const createAdminClient = ({ client, ...options }: ApiClientOptions) =>
  withIdentity(createClient<AdminPaths>({ credentials: 'include', ...options }), client);

export type { AdminPaths, MemberPaths, PublicPaths };
