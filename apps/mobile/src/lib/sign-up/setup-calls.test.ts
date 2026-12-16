import { useSessionStore } from '@/stores/session';
import { AppError } from '../errors';
import {
  completeOnboarding,
  isAgeGateBlocked,
  loadRuleDocuments,
  recordRuleConsents,
  registerPushToken,
  saveLocation,
  saveSetUpStep,
  searchCities,
} from './setup-calls';

const json = (status: number, body: unknown) =>
  new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let fetchMock: jest.SpyInstance;
const sentAll = async () =>
  Promise.all(
    fetchMock.mock.calls.map(async ([request]: [Request]) => {
      const text = await request.clone().text();
      const url = new URL(request.url);
      return {
        method: request.method,
        path: url.pathname,
        query: url.search,
        body: text ? (JSON.parse(text) as unknown) : null,
      };
    }),
  );

const problem = (status: number, reason: string) =>
  json(status, {
    type: 'about:blank',
    title: 'Refused',
    status,
    instance: '/v1/test',
    request_id: 'req_12345678',
    reason,
  });

const member = {
  id: '0190a000-0000-7000-8000-000000000371',
  status: 'onboarding' as const,
  onboarding_step: 5,
  onboarding_completed_at: null,
  locale: 'en' as const,
};

const legal = (kind: string, version: string) => ({
  id: `0190a000-0000-7000-8000-00000000${kind === 'terms' ? '0001' : kind === 'privacy' ? '0002' : '0003'}`,
  kind,
  locale: 'en',
  version,
  title: kind,
  short_version_md: '',
  body_md: '',
  status: 'published',
  published_at: null,
  effective_at: null,
  // MOD-16-API-01 (#567) added these to LegalDocument.
  is_material_change: false,
  reaccept_from: null,
  change_summary: null,
});

beforeEach(() => useSessionStore.getState().setMember(member));
afterEach(() => {
  jest.restoreAllMocks();
  useSessionStore.getState().clear();
});

describe('saveSetUpStep', () => {
  it('patches one step and keeps the step the API answers on the member', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(json(200, { onboarding_step: 6 }));
    expect(await saveSetUpStep({ step: 'birth_date', birth_date: '1999-03-14' })).toBe(6);
    expect(await sentAll()).toEqual([
      {
        method: 'PATCH',
        path: '/v1/me/onboarding',
        query: '',
        body: { step: 'birth_date', birth_date: '1999-03-14' },
      },
    ]);
    expect(useSessionStore.getState().member?.onboarding_step).toBe(6);
  });

  it('a refusal reaches the caller as an AppError; under 18 is recognised', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(problem(403, 'age_gate_blocked'));
    const failure = await saveSetUpStep({ step: 'birth_date', birth_date: '2010-01-01' }).catch(
      (thrown: unknown) => thrown,
    );
    expect(failure).toBeInstanceOf(AppError);
    expect(isAgeGateBlocked(failure as AppError)).toBe(true);
    expect(useSessionStore.getState().member?.onboarding_step).toBe(5);
  });
});

describe('C5: the rule documents and the four consents', () => {
  it('reads Terms, Privacy and Guidelines in the locale', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input) =>
        Promise.resolve(
          json(200, legal(new URL((input as Request).url).pathname.split('/').pop()!, '1.0')),
        ),
      );
    const documents = await loadRuleDocuments('pcm');
    expect(documents.guidelines.version).toBe('1.0');
    expect((await sentAll()).map((call) => `${call.path}${call.query}`).sort()).toEqual([
      '/v1/legal/guidelines?locale=pcm',
      '/v1/legal/privacy?locale=pcm',
      '/v1/legal/terms?locale=pcm',
    ]);
  });

  it('records 18+, then each document with the version shown, and moves to step 10', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          json(201, { id: '0190a000-0000-7000-8000-00000000c005', kind: 'terms', version: '1.0' }),
        ),
      );
    const documents = {
      terms: { id: 'd-terms', version: '1.0' },
      privacy: { id: 'd-privacy', version: '2.1' },
      guidelines: { id: 'd-guidelines', version: '1.3' },
    };
    expect(await recordRuleConsents(documents)).toBe(10);
    expect((await sentAll()).map((call) => call.body)).toEqual([
      { kind: 'age_18', action: 'granted', screen_code: 'C5' },
      {
        kind: 'terms',
        document_id: 'd-terms',
        version: '1.0',
        action: 'granted',
        screen_code: 'C5',
      },
      {
        kind: 'privacy',
        document_id: 'd-privacy',
        version: '2.1',
        action: 'granted',
        screen_code: 'C5',
      },
      {
        kind: 'guidelines',
        document_id: 'd-guidelines',
        version: '1.3',
        action: 'granted',
        screen_code: 'C5',
      },
    ]);
    expect(useSessionStore.getState().member?.onboarding_step).toBe(10);
  });

  it('stops at the first refused consent and leaves the step alone', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        json(201, { id: '0190a000-0000-7000-8000-00000000c005', kind: 'age_18', version: '1.0' }),
      )
      .mockResolvedValueOnce(problem(422, 'version_not_current'));
    const documents = {
      terms: { id: 'd-terms', version: '0.9' },
      privacy: { id: 'd-privacy', version: '2.1' },
      guidelines: { id: 'd-guidelines', version: '1.3' },
    };
    await expect(recordRuleConsents(documents)).rejects.toMatchObject({
      reason: 'version_not_current',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useSessionStore.getState().member?.onboarding_step).toBe(5);
  });
});

describe('completeOnboarding', () => {
  it('posts complete and makes the member active', async () => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json(200, { status: 'active' }));
    await completeOnboarding();
    expect((await sentAll())[0]).toMatchObject({
      method: 'POST',
      path: '/v1/me/onboarding/complete',
    });
    expect(useSessionStore.getState().member?.status).toBe('active');
  });
});

describe('C6: cities and the location', () => {
  const city = (id: number, name: string) => ({
    id,
    name,
    country: 'NG',
    admin_area: 'Lagos State',
    market_status: 'live',
  });

  it('searches cities by what was typed, at most four, and nothing for blank input', async () => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(200, {
        type: 'cities',
        items: [1, 2, 3, 4, 5].map((n) => city(n, `La ${n}`)),
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      }),
    );
    expect(await searchCities('   ')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    const found = await searchCities(' La ');
    expect(found).toHaveLength(4);
    expect(found[0]).toEqual({ id: 1, name: 'La 1', country: 'NG', admin_area: 'Lagos State' });
    expect((await sentAll())[0]).toMatchObject({ path: '/v1/options/cities', query: '?q=La' });
  });

  it('a GPS point records the location consent first, then saves the point', async () => {
    fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        json(201, { id: '0190a000-0000-7000-8000-00000000c006', kind: 'location', version: '1.0' }),
      )
      .mockResolvedValueOnce(
        json(200, { city: { id: 1, name: 'Lagos', country: 'NG' }, market_status: 'live' }),
      );
    expect(
      await saveLocation({ source: 'gps', latitude: 6.52, longitude: 3.38, precise_ok: false }),
    ).toEqual({ city: 'Lagos' });
    expect((await sentAll()).map((call) => [call.method, call.path, call.body])).toEqual([
      ['POST', '/v1/consents', { kind: 'location', action: 'granted', screen_code: 'C6' }],
      [
        'PUT',
        '/v1/me/location',
        { source: 'gps', latitude: 6.52, longitude: 3.38, precise_ok: false },
      ],
    ]);
  });

  it('a picked city sends no consent; a waitlist city is refused', async () => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(problem(403, 'market_waitlist'));
    await expect(saveLocation({ source: 'city', city_id: 9 })).rejects.toMatchObject({
      reason: 'market_waitlist',
    });
    expect((await sentAll()).map((call) => call.path)).toEqual(['/v1/me/location']);
  });
});

describe('C7: the push token', () => {
  it('registers the token with what the system allowed', async () => {
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      json(201, {
        id: '0190a000-0000-7000-8000-00000000c007',
        platform: 'ios',
        os_permission: 'provisional',
        is_active: true,
        created_at: '2026-12-12T10:00:00.000Z',
      }),
    );
    await registerPushToken({
      token: 'ExponentPushToken[abc]',
      platform: 'ios',
      os_permission: 'provisional',
    });
    expect((await sentAll())[0]).toEqual({
      method: 'POST',
      path: '/v1/me/push-tokens',
      query: '',
      body: { token: 'ExponentPushToken[abc]', platform: 'ios', os_permission: 'provisional' },
    });
  });
});
