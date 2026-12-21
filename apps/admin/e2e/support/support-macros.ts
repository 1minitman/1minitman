import { problem, type FakeConsole } from './console-api';

// A27's support macros (P-0742) on the fake API: a few made-up macros; the list by name, all or by
// state; create (a name in use is 409 `duplicate`; a placeholder other than `{nickname}` is 422 on
// `body.<locale>`); PATCH with `If-Match` = `updated_at` in microseconds, as the API sets it; and
// delete with a reason. Concrete paths per macro, so the shared fake's path table stays as it is.

export const REFUND_MACRO = '0191a2b3-c4d5-7e6f-8a9b-6d0000000001';
export const WELCOME_MACRO = '0191a2b3-c4d5-7e6f-8a9b-6d0000000002';
export const OLD_MACRO = '0191a2b3-c4d5-7e6f-8a9b-6d0000000003';
export const NEW_MACRO = '0191a2b3-c4d5-7e6f-8a9b-6d0000000004';

interface Macro {
  id: string;
  name: string;
  body: { en: string; pcm?: string; fr?: string };
  topic_key: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** An `updated_at` to the microsecond, as the API writes it. */
const stamp = (micros: bigint) => {
  const millis = Number(micros / 1000n);
  const fraction = (micros % 1_000_000n).toString().padStart(6, '0');
  return `${new Date(millis).toISOString().slice(0, 19)}.${fraction}Z`;
};
// The version the fake API holds, kept apart from the text it sends: the page must derive the
// same number from `updated_at` alone.
const versions = new Map<string, bigint>();
const etagOf = (macro: Macro) => `"${(versions.get(macro.updated_at) ?? -1n).toString()}"`;

let clock = 1_797_758_130_123_456n;
const tick = () => {
  clock += 1_234_567n;
  const at = stamp(clock);
  versions.set(at, clock);
  return at;
};

/** The API's placeholder rule, simply: `{nickname}` only. */
const badLocales = (body: Record<string, string> | undefined) =>
  Object.entries(body ?? {})
    .filter(([, text]) => [...text.matchAll(/\{(\w+)\}/g)].some((m) => m[1] !== 'nickname'))
    .map(([locale]) => locale);

export const answerSupportMacros = (console: FakeConsole) => {
  const macros: Macro[] = [
    {
      id: REFUND_MACRO,
      name: 'Refund on the way',
      body: {
        en: 'Hi {nickname}, your refund is on the way.',
        fr: 'Bonjour {nickname}, votre remboursement est en route.',
      },
      topic_key: 'billing',
      is_active: true,
      created_at: tick(),
      updated_at: tick(),
    },
    {
      id: WELCOME_MACRO,
      name: 'Welcome',
      body: { en: 'Welcome to 1Minitman, {nickname}.' },
      topic_key: null,
      is_active: true,
      created_at: tick(),
      updated_at: tick(),
    },
    {
      id: OLD_MACRO,
      name: 'Old holiday hours',
      body: { en: 'We are closed for the holidays.' },
      topic_key: null,
      is_active: false,
      created_at: tick(),
      updated_at: tick(),
    },
  ];
  const find = (path: string) => macros.find((item) => path.endsWith(item.id));
  const refused = (body: Record<string, string> | undefined) => {
    const locales = badLocales(body);
    return locales.length > 0
      ? problem(422, 'validation', {
          errors: locales.map((locale) => ({ path: `body.${locale}`, code: 'not_allowed' })),
        })
      : undefined;
  };

  console.answer('GET /admin/v1/support/macros', (_body, _state, _path, query) => {
    const active = query.get('active');
    const items = macros
      .filter((item) => active === null || String(item.is_active) === active)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { status: 200, json: { items } };
  });
  console.answer('POST /admin/v1/support/macros', (body) => {
    const { reason: _reason, ...fields } = body as Pick<Macro, 'name' | 'body'> &
      Partial<Pick<Macro, 'topic_key' | 'is_active'>> & { reason: string };
    if (macros.some((item) => item.name === fields.name)) return problem(409, 'duplicate');
    const bad = refused(fields.body);
    if (bad) return bad;
    const now = tick();
    const added: Macro = {
      id: NEW_MACRO,
      topic_key: null,
      is_active: true,
      ...fields,
      created_at: now,
      updated_at: now,
    };
    macros.push(added);
    return { status: 201, json: added, headers: { etag: etagOf(added) } };
  });
  for (const id of [REFUND_MACRO, WELCOME_MACRO, OLD_MACRO, NEW_MACRO]) {
    console.answer(`PATCH /admin/v1/support/macros/${id}`, (body, state, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.calls.at(-1)?.ifMatch !== etagOf(item)) return problem(412, 'precondition_failed');
      const { reason: _reason, ...fields } = body as Partial<Macro> & { reason: string };
      if (
        fields.name !== undefined &&
        macros.some((other) => other.id !== item.id && other.name === fields.name)
      ) {
        return problem(409, 'duplicate');
      }
      const bad = refused(fields.body);
      if (bad) return bad;
      Object.assign(item, fields, { updated_at: tick() });
      return { status: 200, json: item, headers: { etag: etagOf(item) } };
    });
    console.answer(`DELETE /admin/v1/support/macros/${id}`, (_body, _state, path) => {
      const index = macros.findIndex((item) => path.endsWith(item.id));
      if (index < 0) return problem(404, 'not_found');
      macros.splice(index, 1);
      return { status: 204 };
    });
  }
  /** Changes a macro behind the page's back (another admin), for the 412 case. */
  const changeElsewhere = (id: string) => {
    const item = macros.find((macro) => macro.id === id);
    if (item) {
      item.body = { ...item.body, en: `${item.body.en} (edited elsewhere)` };
      item.updated_at = tick();
    }
  };
  return { macros, changeElsewhere };
};
