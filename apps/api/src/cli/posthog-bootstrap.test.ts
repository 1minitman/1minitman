import { describe, expect, test } from 'bun:test';
import {
  bootstrap,
  createClient,
  drift,
  main,
  POSTHOG_HOST,
  PRIVACY_SETTINGS,
  type Project,
} from './posthog-bootstrap';

// MOD-18-OPS-01 (P-0343): the PostHog bootstrap against a fake PostHog. No request leaves the
// machine; the fake records each call so the tests see what would be sent.
const KEY = 'phx_test_personal_key_never_printed';
const COPY_KEY =
  'Copy each project key from PostHog: the project, Settings, Project, "Project API key".';
const ORG = '0190f0f0-0000-7000-8000-000000000001';

interface Call {
  method: string;
  path: string;
  body: unknown;
  auth: string | null;
}

const fakePostHog = (
  options: { projects?: Project[]; organizations?: number; fail?: number } = {},
) => {
  const calls: Call[] = [];
  const projects = [...(options.projects ?? [])];
  let nextId = 100;
  const fetchImpl = (url: string, init: RequestInit) => {
    const { pathname, search } = new URL(url);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({
      method: init.method ?? 'GET',
      path: pathname + search,
      body,
      auth: new Headers(init.headers).get('Authorization'),
    });
    const json = (status: number, value: unknown) =>
      Promise.resolve(new Response(JSON.stringify(value), { status }));
    if (options.fail) return json(options.fail, { detail: 'Invalid personal API key.' });
    if (pathname === '/api/organizations/') {
      const count = options.organizations ?? 1;
      const results = Array.from({ length: count }, (_, i) => ({
        id: i === 0 ? ORG : `org-${i}`,
        name: `Org ${i}`,
      }));
      return json(200, { results, next: null });
    }
    const base = `/api/organizations/${ORG}/projects/`;
    if (pathname === base && init.method === 'GET') {
      // Two pages, to prove the list is followed to its end.
      if (search === '')
        return json(200, {
          results: projects.slice(0, 1),
          next: `${POSTHOG_HOST}${base}?offset=1`,
        });
      return json(200, { results: projects.slice(1), next: null });
    }
    if (pathname === base && init.method === 'POST') {
      // PostHog ignores one setting on create, so the script must notice and patch it.
      const made = {
        id: nextId++,
        api_token: `phc_public_${nextId}`,
        ...body,
        heatmaps_opt_in: null,
      } as unknown as Project;
      projects.push(made);
      return json(201, made);
    }
    const match = /\/projects\/(\d+)\/$/.exec(pathname);
    if (match && init.method === 'PATCH') {
      const project = projects.find((p) => p.id === Number(match[1]))!;
      Object.assign(project, body);
      return json(200, project);
    }
    return json(404, { detail: 'Not found.' });
  };
  return { calls, projects, fetchImpl };
};

const project = (
  id: number,
  name: string,
  settings: Record<string, unknown> = PRIVACY_SETTINGS,
): Project => ({
  id,
  name,
  api_token: `phc_public_${id}`,
  ...settings,
});

describe('posthog-bootstrap', () => {
  test('creates both projects on EU Cloud with every privacy setting, patching what create ignored', async () => {
    const fake = fakePostHog();
    const lines: string[] = [];
    expect(
      await main([], { POSTHOG_PERSONAL_API_KEY: KEY }, fake.fetchImpl, (l) => lines.push(l)),
    ).toBe(0);
    const posts = fake.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => (c.body as { name: string }).name)).toEqual([
      '1minitman staging',
      '1minitman production',
    ]);
    for (const post of posts) expect(post.body).toMatchObject(PRIVACY_SETTINGS);
    expect(fake.calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
      { heatmaps_opt_in: false },
      { heatmaps_opt_in: false },
    ]);
    for (const p of fake.projects) expect(drift(p)).toEqual({});
    expect(lines).toEqual([
      'staging: created; project id 100',
      'production: created; project id 101',
      COPY_KEY,
    ]);
    // No key of any kind reaches the output: not the personal key, not a project key.
    expect(lines.join('\n')).not.toContain('phc_');
    expect(fake.calls.every((c) => c.auth === `Bearer ${KEY}`)).toBe(true);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('run again it changes nothing; a drifted setting is put back, found by name in any case', async () => {
    const fake = fakePostHog({
      projects: [
        project(7, '1minitman staging'),
        project(8, '1MINITMAN Production', {
          ...PRIVACY_SETTINGS,
          anonymize_ips: false,
          session_recording_opt_in: true,
        }),
      ],
    });
    const lines: string[] = [];
    expect(
      await main([], { POSTHOG_PERSONAL_API_KEY: KEY }, fake.fetchImpl, (l) => lines.push(l)),
    ).toBe(0);
    expect(fake.calls.filter((c) => c.method !== 'GET')).toEqual([
      expect.objectContaining({
        method: 'PATCH',
        path: `/api/organizations/${ORG}/projects/8/`,
        body: { anonymize_ips: true, session_recording_opt_in: false },
      }),
    ]);
    expect(lines).toEqual([
      'staging: unchanged; project id 7',
      'production: updated (anonymize_ips, session_recording_opt_in); project id 8',
      COPY_KEY,
    ]);
    expect(lines.join('\n')).not.toContain('phc_');
  });

  test('--check reports and writes nothing', async () => {
    const fake = fakePostHog({
      projects: [
        project(7, '1minitman staging', { ...PRIVACY_SETTINGS, autocapture_opt_out: false }),
      ],
    });
    const lines: string[] = [];
    expect(
      await main(['--check'], { POSTHOG_PERSONAL_API_KEY: KEY }, fake.fetchImpl, (l) =>
        lines.push(l),
      ),
    ).toBe(0);
    expect(fake.calls.every((c) => c.method === 'GET')).toBe(true);
    expect(lines).toEqual([
      'staging: would update (autocapture_opt_out); project id 7',
      'production: would create',
      COPY_KEY,
    ]);
  });

  test('refusals: no key, an unknown argument, several organizations, a key PostHog refuses', async () => {
    const lines: string[] = [];
    const say = (l: string) => lines.push(l);
    expect(await main([], {}, fakePostHog().fetchImpl, say)).toBe(2);
    expect(
      await main(['--apply'], { POSTHOG_PERSONAL_API_KEY: KEY }, fakePostHog().fetchImpl, say),
    ).toBe(2);
    expect(
      await main(
        [],
        { POSTHOG_PERSONAL_API_KEY: KEY },
        fakePostHog({ organizations: 2 }).fetchImpl,
        say,
      ),
    ).toBe(1);
    const chosen = fakePostHog({ organizations: 2 });
    expect(
      await main(
        [],
        { POSTHOG_PERSONAL_API_KEY: KEY, POSTHOG_ORGANIZATION_ID: ORG },
        chosen.fetchImpl,
        say,
      ),
    ).toBe(0);
    expect(
      await main(
        [],
        { POSTHOG_PERSONAL_API_KEY: KEY, POSTHOG_ORGANIZATION_ID: 'nope' },
        chosen.fetchImpl,
        say,
      ),
    ).toBe(1);
    expect(
      await main([], { POSTHOG_PERSONAL_API_KEY: KEY }, fakePostHog({ fail: 401 }).fetchImpl, say),
    ).toBe(1);
    const unreachable = () => Promise.reject(new Error(`socket closed ${KEY}`));
    expect(await main([], { POSTHOG_PERSONAL_API_KEY: KEY }, unreachable, say)).toBe(1);
    expect(lines).toContain('GET /api/organizations/: HTTP 401: Invalid personal API key.');
    expect(lines).toContain('PostHog could not be reached');
    expect(lines.some((l) => l.includes('set POSTHOG_ORGANIZATION_ID'))).toBe(true);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  test('a list that never ends is stopped', async () => {
    const endless = (url: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            results: [],
            next: `${POSTHOG_HOST}${new URL(url).pathname}?page=next`,
          }),
          {
            status: 200,
          },
        ),
      );
    await expect(bootstrap(createClient(KEY, endless), { check: true })).rejects.toThrow(
      /more than 50 pages/,
    );
  });

  test('a project PostHog will not make private stops the run', async () => {
    const fake = fakePostHog();
    const stubborn = (url: string, init: RequestInit) =>
      init.method === 'PATCH'
        ? Promise.resolve(
            new Response(
              JSON.stringify(project(100, '1minitman staging', { anonymize_ips: false })),
              { status: 200 },
            ),
          )
        : fake.fetchImpl(url, init);
    await expect(bootstrap(createClient(KEY, stubborn), { check: false })).rejects.toThrow(
      /still has/,
    );
  });
});
