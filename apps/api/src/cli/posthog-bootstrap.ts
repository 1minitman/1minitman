// PostHog projects per environment (MOD-18-OPS-01, P-0343; the owner said yes to automating it on
// 11 Dec 2026). The owner runs it in their own shell, never CI:
//
//   POSTHOG_PERSONAL_API_KEY=… bun src/cli/posthog-bootstrap.ts [--check]
//
// For each environment (staging, production) it finds the project named "1minitman <environment>"
// in the owner's PostHog organization on EU Cloud, creates it when there is none, and sets the
// privacy settings of MOD-18 (§5, [WEB §8]): IP addresses dropped, autocapture off, session
// replay off, and every other optional capture off (heatmaps, console logs, performance,
// web vitals, exceptions, surveys). Run again, it changes only what drifted. `--check` reports
// and changes nothing. It prints each project's numeric id and public project key (the key the
// clients send events with, public by design) to the terminal only; the personal API key is
// read from the environment and never printed, logged or written anywhere.
//
// Endpoints, fields and scopes are PostHog's OpenAPI description (posthog.com/openapi.json,
// read 11 Dec 2026): GET /api/organizations/ (organization:read), GET and POST
// /api/organizations/{organization_id}/projects/ (project:read, project:write), PATCH
// /api/organizations/{organization_id}/projects/{id}/ (project:write). The key needs those
// scopes. EU Cloud only: a project lives in the region of the host it was created on.

export const POSTHOG_HOST = 'https://eu.posthog.com';
export const ENVIRONMENTS = ['staging', 'production'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export const projectName = (environment: Environment) => `1minitman ${environment}`;

/** The settings every project must have (MOD-18 §5, [WEB §8]): capture as little as possible. */
export const PRIVACY_SETTINGS = {
  anonymize_ips: true,
  autocapture_opt_out: true,
  session_recording_opt_in: false,
  heatmaps_opt_in: false,
  capture_console_log_opt_in: false,
  capture_performance_opt_in: false,
  autocapture_web_vitals_opt_in: false,
  autocapture_exceptions_opt_in: false,
  surveys_opt_in: false,
} as const;
type Setting = keyof typeof PRIVACY_SETTINGS;

export interface Project {
  id: number;
  name: string;
  api_token: string;
  [setting: string]: unknown;
}

/** The settings of a project that differ from `PRIVACY_SETTINGS`. */
export const drift = (project: Project): Partial<Record<Setting, boolean>> =>
  Object.fromEntries(
    (Object.entries(PRIVACY_SETTINGS) as [Setting, boolean][]).filter(
      ([setting, wanted]) => project[setting] !== wanted,
    ),
  );

/** A refusal from PostHog: the status and PostHog's own `detail`, never the request's headers. */
export class PostHogError extends Error {
  override readonly name = 'PostHogError';
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export const createClient = (key: string, fetchImpl: Fetch = fetch) => {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetchImpl(`${POSTHOG_HOST}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const detail = await response
        .json()
        .then((json: unknown) => {
          const detail = (json as { detail?: unknown } | null)?.detail;
          return typeof detail === 'string' ? detail : '';
        })
        .catch(() => '');
      throw new PostHogError(
        `${method} ${path}: HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
    }
    return (await response.json()) as T;
  };
  /** Every page of a paginated list. */
  const all = async <T>(path: string): Promise<T[]> => {
    const items: T[] = [];
    let next: string | null = path;
    while (next) {
      const page: { results: T[]; next: string | null } = await call('GET', next);
      items.push(...page.results);
      next = page.next ? new URL(page.next).pathname + new URL(page.next).search : null;
    }
    return items;
  };
  return { call, all };
};

export interface Outcome {
  environment: Environment;
  id: number | null;
  apiToken: string | null;
  action: 'created' | 'updated' | 'unchanged' | 'would create' | 'would update';
  changed: string[];
}

/** Finds or creates each environment's project and sets its privacy settings. */
export const bootstrap = async (
  client: ReturnType<typeof createClient>,
  options: { check: boolean; organizationId?: string },
): Promise<Outcome[]> => {
  const organizations = await client.all<{ id: string; name: string }>('/api/organizations/');
  const organization = options.organizationId
    ? organizations.find((org) => org.id === options.organizationId)
    : organizations.length === 1
      ? organizations[0]
      : undefined;
  if (!organization) {
    throw new PostHogError(
      options.organizationId
        ? 'POSTHOG_ORGANIZATION_ID names no organization this key can read'
        : `This key reads ${organizations.length} organizations: set POSTHOG_ORGANIZATION_ID to one of them`,
    );
  }
  const base = `/api/organizations/${organization.id}/projects/`;
  const projects = await client.all<Project>(base);
  const outcomes: Outcome[] = [];
  for (const environment of ENVIRONMENTS) {
    const name = projectName(environment);
    const found = projects.find((project) => project.name.toLowerCase() === name.toLowerCase());
    if (!found) {
      if (options.check) {
        outcomes.push({
          environment,
          id: null,
          apiToken: null,
          action: 'would create',
          changed: [],
        });
        continue;
      }
      const made = await client.call<Project>('POST', base, { name, ...PRIVACY_SETTINGS });
      const missed = drift(made);
      const project =
        Object.keys(missed).length > 0
          ? await client.call<Project>('PATCH', `${base}${made.id}/`, missed)
          : made;
      assertPrivate(project);
      outcomes.push({
        environment,
        id: project.id,
        apiToken: project.api_token,
        action: 'created',
        changed: [],
      });
      continue;
    }
    const changes = drift(found);
    const changed = Object.keys(changes);
    if (changed.length === 0) {
      outcomes.push({
        environment,
        id: found.id,
        apiToken: found.api_token,
        action: 'unchanged',
        changed,
      });
    } else if (options.check) {
      outcomes.push({
        environment,
        id: found.id,
        apiToken: found.api_token,
        action: 'would update',
        changed,
      });
    } else {
      const project = await client.call<Project>('PATCH', `${base}${found.id}/`, changes);
      assertPrivate(project);
      outcomes.push({
        environment,
        id: project.id,
        apiToken: project.api_token,
        action: 'updated',
        changed,
      });
    }
  }
  return outcomes;
};

/** PostHog answered with a project that still differs: stop rather than report success. */
const assertPrivate = (project: Project) => {
  const left = Object.keys(drift(project));
  if (left.length > 0) {
    throw new PostHogError(`project ${project.id} still has ${left.join(', ')} not as required`);
  }
};

/** The lines printed for the owner: no personal key, only ids and public project keys. */
export const report = (outcomes: readonly Outcome[]): string[] =>
  outcomes.map((outcome) =>
    [
      `${outcome.environment}: ${outcome.action}`,
      outcome.changed.length > 0 ? ` (${outcome.changed.join(', ')})` : '',
      outcome.id === null ? '' : `; project id ${outcome.id}; project API key ${outcome.apiToken}`,
    ].join(''),
  );

export const main = async (
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: Fetch = fetch,
  out: (line: string) => void = console.log,
): Promise<number> => {
  const key = env.POSTHOG_PERSONAL_API_KEY;
  if (!key) {
    out(
      'POSTHOG_PERSONAL_API_KEY is not set (a personal API key with organization:read and project:write).',
    );
    return 2;
  }
  const unknown = argv.filter((arg) => arg !== '--check');
  if (unknown.length > 0) {
    out(`Unknown argument: ${unknown.join(' ')} (only --check)`);
    return 2;
  }
  try {
    const outcomes = await bootstrap(createClient(key, fetchImpl), {
      check: argv.includes('--check'),
      ...(env.POSTHOG_ORGANIZATION_ID ? { organizationId: env.POSTHOG_ORGANIZATION_ID } : {}),
    });
    for (const line of report(outcomes)) out(line);
    return 0;
  } catch (error) {
    out(error instanceof PostHogError ? error.message : 'PostHog could not be reached');
    return 1;
  }
};

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2), process.env));
}
