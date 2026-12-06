// A local stand-in for Resend and Termii, for tests only. It answers the two send routes in the
// vendors' shapes and keeps each request, so a test can assert what left the adapter. A test
// sets `next` to make the following call fail the way a vendor can.

export interface VendorRequest {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export type VendorBehaviour =
  | { kind: 'ok' }
  | { kind: 'status'; status: number; retryAfter?: string }
  | { kind: 'slow'; delayMs: number }
  | { kind: 'not_json' }
  | { kind: 'no_id' };

export const startLocalVendors = () => {
  const requests: VendorRequest[] = [];
  const state: { next: VendorBehaviour } = { next: { kind: 'ok' } };
  let n = 0;

  const server = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      requests.push({ path, headers: Object.fromEntries(request.headers), body });
      const behaviour = state.next;
      state.next = { kind: 'ok' };

      if (behaviour.kind === 'status') {
        return Response.json(
          // A vendor's error text can quote the request; adapters must not pass it on.
          { message: `refused: ${JSON.stringify(body)}` },
          {
            status: behaviour.status,
            headers: behaviour.retryAfter ? { 'retry-after': behaviour.retryAfter } : {},
          },
        );
      }
      if (behaviour.kind === 'slow') await Bun.sleep(behaviour.delayMs);
      if (behaviour.kind === 'not_json') return new Response('<html>gateway</html>');
      if (behaviour.kind === 'no_id') return Response.json({});

      n += 1;
      if (path === '/emails') return Response.json({ id: `re_${n}` });
      if (path === '/api/sms/send') {
        return Response.json({ message_id: `tm_${n}`, message: 'Successfully Sent' });
      }
      return Response.json({ message: 'not found' }, { status: 404 });
    },
  });

  return {
    url: `http://localhost:${server.port}`,
    requests,
    /** How the next call is answered; back to `ok` after one call. */
    failNext: (behaviour: VendorBehaviour) => {
      state.next = behaviour;
    },
    stop: () => server.stop(true),
  };
};
