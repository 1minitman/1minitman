import { describe, expect, test } from 'bun:test';
import {
  createFlutterwaveChargebacks,
  FlutterwaveQueryError,
  FlutterwaveUnavailableError,
} from './flutterwave/client';

// MOD-10-API-08b (P-0520; rule 23; TRX-308; GAP-MOD10-63): the chargeback calls, over a recording
// fetch. The key is a test value; no request leaves the process.

const KEY = 'FLWSECK_TEST-not-a-real-key-X';
const record = (answer: Response) => {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetcher = ((url: string, init?: RequestInit) => {
    calls.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return Promise.resolve(answer.clone());
  }) as typeof fetch;
  return { calls, fetcher };
};

describe('Flutterwave chargebacks', () => {
  test('a page of chargebacks: ids, amounts in cents, status, the due date and the transaction', async () => {
    const { calls, fetcher } = record(
      Response.json({
        data: [
          {
            id: 1201,
            amount: 9.75,
            status: 'Initiated',
            stage: 'new',
            due_date: '2026-12-20T15:00:00.000Z',
            tx_ref: 'fw.abc',
            transaction_id: 4242,
            comment: 'card holder disputes',
          },
          { id: 'x2', status: 'won', amount: 'n/a' },
          { status: 'lost' },
          { id: 3 },
        ],
        meta: { page_info: { total_pages: 3 } },
      }),
    );
    const chargebacks = createFlutterwaveChargebacks({ secretKey: KEY, fetch: fetcher });
    expect(await chargebacks.list(2, '2026-09-01')).toEqual({
      items: [
        {
          id: '1201',
          amountUsdCents: 975,
          status: 'initiated',
          stage: 'new',
          dueDate: '2026-12-20T15:00:00.000Z',
          txRef: 'fw.abc',
          transactionId: '4242',
          comment: 'card holder disputes',
        },
        {
          id: 'x2',
          amountUsdCents: null,
          status: 'won',
          stage: null,
          dueDate: null,
          txRef: null,
          transactionId: null,
          comment: null,
        },
      ],
      totalPages: 3,
    });
    expect(calls[0]?.url).toBe('https://api.flutterwave.com/v3/chargebacks?page=2&from=2026-09-01');
    const one = createFlutterwaveChargebacks({
      secretKey: KEY,
      fetch: record(Response.json({ data: [], meta: { page_info: { total_pages: 'x' } } })).fetcher,
    });
    expect(await one.list(1, '2026-09-01')).toEqual({ items: [], totalPages: 1 });
  });

  test('accept or decline, with the comment', async () => {
    const { calls, fetcher } = record(Response.json({ status: 'success' }));
    await createFlutterwaveChargebacks({ secretKey: KEY, fetch: fetcher }).decide(
      '1201',
      'decline',
      'the member used the plan',
    );
    expect(calls).toEqual([
      {
        url: 'https://api.flutterwave.com/v3/chargebacks/1201',
        method: 'PUT',
        body: { action: 'decline', comment: 'the member used the plan' },
      },
    ]);
  });

  test('no key: no request; a refusal or an unreadable list is a query error', async () => {
    const { calls, fetcher } = record(Response.json({}));
    const off = createFlutterwaveChargebacks({ secretKey: '', fetch: fetcher });
    await expect(off.list(1, '2026-09-01')).rejects.toBeInstanceOf(FlutterwaveUnavailableError);
    expect(calls).toEqual([]);
    for (const answer of [new Response('', { status: 500 }), Response.json({ data: 'x' })]) {
      const chargebacks = createFlutterwaveChargebacks({
        secretKey: KEY,
        fetch: record(answer).fetcher,
      });
      await expect(chargebacks.list(1, '2026-09-01')).rejects.toBeInstanceOf(FlutterwaveQueryError);
    }
    const refused = createFlutterwaveChargebacks({
      secretKey: KEY,
      fetch: record(new Response('{}', { status: 400 })).fetcher,
    });
    await expect(refused.decide('1', 'accept', 'x')).rejects.toBeInstanceOf(FlutterwaveQueryError);
  });
});
