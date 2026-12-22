import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import type { ClientRequest, IncomingMessage } from 'node:http';
import {
  checkLink,
  LinkCheckTimeout,
  type LinkCheckPorts,
  type LinkCheckResult,
  type LinkRequest,
  type LinkResponse,
} from '../domain/link-check';

/*
 * The link check's real ports (MOD-15-API-06a, P-0854; rule 16): the system resolver, and an
 * https request that connects to the address the check approved. The URL's host is sent as
 * `Host` and as the TLS server name, so the certificate is still checked against the name, but no
 * second lookup can send the connection elsewhere (DNS rebinding). The body is never read: the
 * response is destroyed as soon as its status and `Location` are known.
 */

/** Sent as `User-Agent`: says what is asking, and nothing about who. */
export const LINK_CHECK_USER_AGENT = '1minitman-link-check/1';

type Lookup = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<{ address: string; family: number }[]>;
type Request = (
  options: RequestOptions,
  callback: (response: IncomingMessage) => void,
) => ClientRequest;

/** The request options for one hop: to the approved address, named as the URL's host. */
export const linkRequestOptions = (request: LinkRequest): RequestOptions => {
  const host = request.url.hostname.replace(/^\[|\]$/g, '');
  return {
    host: request.address,
    port: request.url.port ? Number(request.url.port) : 443,
    path: `${request.url.pathname}${request.url.search}`,
    method: request.method,
    // The certificate is checked against the name; an IP literal has no server name to send.
    ...(isIP(host) ? {} : { servername: host }),
    headers: { host: request.url.host, 'user-agent': LINK_CHECK_USER_AGENT, accept: '*/*' },
    agent: false,
    timeout: request.timeoutMs,
  };
};

export const nodeLinkCheckPorts = (
  deps: { lookup?: Lookup; request?: Request } = {},
): LinkCheckPorts => {
  const lookup = deps.lookup ?? (dnsLookup as unknown as Lookup);
  const send = deps.request ?? (httpsRequest as unknown as Request);
  return {
    resolve: async (hostname) =>
      (await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address),
    request: (request) =>
      new Promise<LinkResponse>((resolve, reject) => {
        const outgoing = send(linkRequestOptions(request), (response) => {
          const location = response.headers.location;
          resolve({
            status: response.statusCode ?? 0,
            location: typeof location === 'string' ? location : null,
          });
          response.destroy();
        });
        outgoing.on('timeout', () => outgoing.destroy(new LinkCheckTimeout()));
        outgoing.on('error', reject);
        outgoing.end();
      }),
    now: () => Date.now(),
  };
};

export interface LinkChecker {
  check(url: string): Promise<LinkCheckResult>;
}

export const createLinkChecker = (ports: LinkCheckPorts = nodeLinkCheckPorts()): LinkChecker => ({
  check: (url) => checkLink(url, ports),
});
