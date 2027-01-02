import { createPrivacyCalls, type PrivacyClient } from './privacy';

// LG6's calls (P-1439) against a stand-in client. Synthetic values only.
const DOC = { kind: 'privacy', version: '3.1', locale: 'en' };
const AT = '2026-12-20T09:00:00.000Z';
const PAGE = {
  current: [
    {
      kind: 'genotype',
      action: 'granted',
      version: '3.1',
      document: DOC,
      created_at: AT,
      erase_by: null,
    },
    {
      kind: 'faith',
      action: 'withdrawn',
      version: '3.1',
      document: DOC,
      created_at: AT,
      erase_by: AT,
    },
  ],
  items: [],
  next_cursor: null,
  prev_cursor: null,
  has_more: false,
};
const STATE = {
  genotype: { granted: true, erase_by: null },
  faith: { granted: false, erase_by: AT },
};

const client = () => {
  const GET = jest.fn(async () => ({ data: PAGE as unknown }));
  const PUT = jest.fn(async () => ({ data: STATE as unknown }));
  return { client: { GET, PUT } as PrivacyClient, GET, PUT };
};

test('the consents: the first page without a cursor, the next with it', async () => {
  const { client: c, GET } = client();
  const calls = createPrivacyCalls(c);
  expect(await calls.consents()).toEqual(PAGE);
  expect(GET).toHaveBeenLastCalledWith('/v1/me/consents', { params: { query: {} } });
  await calls.consents('c2');
  expect(GET).toHaveBeenLastCalledWith('/v1/me/consents', { params: { query: { cursor: 'c2' } } });
});

test('a switch sends its kind only, true to grant and false to withdraw', async () => {
  const { client: c, PUT } = client();
  const calls = createPrivacyCalls(c);
  expect(await calls.setSensitive('faith', false)).toEqual(STATE);
  expect(PUT).toHaveBeenLastCalledWith('/v1/me/privacy/sensitive', { body: { faith: false } });
  await calls.setSensitive('genotype', true);
  expect(PUT).toHaveBeenLastCalledWith('/v1/me/privacy/sensitive', { body: { genotype: true } });
});
