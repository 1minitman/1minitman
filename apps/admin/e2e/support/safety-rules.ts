import { problem, type FakeConsole } from './console-api';

// A17's abuse rules (P-0792) on the fake API: three made-up rules (a live pattern rule, a
// velocity rule with a change waiting for approval, a keyword rule that is off); the list's
// filters and sorts; each rule's hits (never any matched text); the dry run, matching a sample
// by plain words (no regular expression is built here), 429 when told to; and new rules and
// changes, each 202 with an approval request, 409 for a key in use, 412 unless If-Match is the
// version quoted, 422 on `pattern` when told to. Concrete paths per rule, so the shared fake stays
// as it is.

export const CASH_RULE = '0191a2b3-c4d5-7e6f-8a9b-a10000000001';
export const BURST_RULE = '0191a2b3-c4d5-7e6f-8a9b-a10000000002';
export const OLD_RULE = '0191a2b3-c4d5-7e6f-8a9b-a10000000003';
export const GONE_RULE = '0191a2b3-c4d5-7e6f-8a9b-a10000000099';
export const PENDING_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-a20000000001';
export const NEW_APPROVAL = '0191a2b3-c4d5-7e6f-8a9b-a20000000002';
export const HIT_MEMBER = '0191a2b3-c4d5-7e6f-8a9b-a30000000001';

const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

type Rule = Record<string, unknown> & {
  id: string;
  key: string;
  kind: string;
  pattern: string | null;
  action: string;
  version: number;
  hits_7d: number;
  is_active: boolean;
  applies_to: string[];
  locales: string[];
  updated_at: string;
  pending_approval_id: string | null;
};

const make = (over: Partial<Rule> & Pick<Rule, 'id' | 'key' | 'kind'>): Rule => ({
  name: 'A rule',
  pattern: null,
  applies_to: ['message'],
  action: 'flag',
  threshold: {},
  locales: [],
  is_active: true,
  version: 1,
  hits_7d: 0,
  pending_approval_id: null,
  updated_by: { id: '0191a2b3-c4d5-7e6f-8a9b-a40000000001', display_name: 'Ngozi Eze' },
  updated_at: at(-600),
  ...over,
});

/** Plain-word matching for the fake's dry run: each `|` term, with ` ?` read as a space. */
const matches = (pattern: string | null | undefined, sample: string) =>
  (pattern ?? '')
    .split('|')
    .map((term) => term.replaceAll(' ?', ' ').trim().toLowerCase())
    .some((term) => term.length > 0 && sample.toLowerCase().includes(term));

const OUTCOME: Record<string, string> = {
  block_inline: 'block_inline',
  warn_receiver: 'warn_receiver',
  flag: 'flag',
  auto_restrict: 'no_match',
};

export const answerSafetyRules = (console: FakeConsole) => {
  const rules: Rule[] = [
    make({
      id: CASH_RULE,
      key: 'payments.cash_app',
      name: 'Payment apps',
      kind: 'regex',
      pattern: 'cash ?app',
      applies_to: ['bio', 'message'],
      action: 'warn_receiver',
      locales: ['en'],
      version: 3,
      hits_7d: 12,
      updated_at: at(-60),
    }),
    make({
      id: BURST_RULE,
      key: 'burst.messages',
      name: 'Message bursts',
      kind: 'velocity',
      threshold: { window_seconds: 60, count: 20 },
      action: 'auto_restrict',
      version: 2,
      hits_7d: 40,
      pending_approval_id: PENDING_APPROVAL,
      updated_at: at(-30),
    }),
    make({
      id: OLD_RULE,
      key: 'old.words',
      name: 'Old words',
      kind: 'keyword',
      pattern: 'venmo|zelle',
      is_active: false,
      updated_at: at(-900),
    }),
  ];
  /** `testReauth`: the dry run answers its declared 403 `reauth_required` until a step-up (P-1015). */
  // P-1206 (TRX-980): `patternRefusal` adds the field error's reason and position to a refused
  // save, as the API now does; `testPatternRefusal` refuses the dry run's draft pattern with them,
  // on `draft.pattern` as the API names it. Each is a refusal the console's own check did not see.
  const state = {
    testLimited: false,
    refusePattern: false,
    lastQuery: '',
    testReauth: false,
    patternRefusal: undefined as { reason: string; position: number } | undefined,
    testPatternRefusal: undefined as { reason: string; position: number } | undefined,
  };
  const find = (path: string) => rules.find((item) => path.includes(item.id));
  const accepted = (id: string) => ({
    status: 202,
    json: { approval_id: id, status: 'pending', expires_at: at(48 * 60) },
  });

  console.answer('GET /admin/v1/abuse-rules', (_body, _state, _path, query) => {
    state.lastQuery = query.toString();
    let items = [...rules];
    for (const key of ['kind', 'action'] as const) {
      const value = query.get(key);
      if (value) items = items.filter((item) => item[key] === value);
    }
    const surface = query.get('surface');
    if (surface) items = items.filter((item) => item.applies_to.includes(surface));
    const locale = query.get('locale');
    if (locale) items = items.filter((item) => item.locales.includes(locale));
    const active = query.get('active');
    if (active) items = items.filter((item) => String(item.is_active) === active);
    const sort = query.get('sort');
    items.sort((a, b) =>
      sort === 'hits_7d:desc'
        ? b.hits_7d - a.hits_7d
        : sort === 'updated_at:desc'
          ? b.updated_at.localeCompare(a.updated_at)
          : a.key.localeCompare(b.key),
    );
    return { status: 200, json: { items, next_cursor: null, prev_cursor: null, has_more: false } };
  });

  const writeRefusal = (body: Record<string, unknown>) =>
    state.refusePattern && body.pattern !== undefined
      ? {
          status: 422,
          json: {
            type: 'about:blank',
            title: 'Validation',
            status: 422,
            instance: '/admin/v1/abuse-rules',
            request_id: 'req-fake',
            reason: 'validation',
            errors: [
              {
                path: 'pattern',
                code: 'invalid_format',
                message: 'Refused (x) at position 0',
                ...state.patternRefusal,
              },
            ],
          },
        }
      : null;

  console.answer('POST /admin/v1/abuse-rules', (body) => {
    const sent = body as Record<string, unknown>;
    if (rules.some((item) => item.key === sent.key)) return problem(409, 'duplicate');
    return writeRefusal(sent) ?? accepted(NEW_APPROVAL);
  });

  // GAP-MOD09-90 (P-1205): a new rule's dry run. The draft alone; the live set with the draft
  // added where it applies; only live rules named (the draft has no key yet).
  console.answer('POST /admin/v1/abuse-rules/test', (body, fake) => {
    if (state.testReauth && !fake.recentlyVerified) {
      return problem(403, 'reauth_required', { permission: 'abuse_rules.read' });
    }
    if (state.testLimited) return problem(429, 'rate_limited');
    const sent = body as {
      sample: string;
      surface: string;
      draft: { pattern?: string; action: string; applies_to: string[] };
    };
    const own = matches(sent.draft.pattern, sent.sample)
      ? (OUTCOME[sent.draft.action] ?? 'no_match')
      : 'no_match';
    const here = sent.draft.applies_to.includes(sent.surface) ? own : 'no_match';
    const live = rules.filter((other) => other.is_active && matches(other.pattern, sent.sample));
    return {
      status: 200,
      json: {
        rule: own,
        rule_set: here !== 'no_match' ? here : live.length > 0 ? 'flag' : 'no_match',
        matched_rule_keys: live.map((other) => other.key),
      },
    };
  });

  for (const id of [...rules.map((item) => item.id), GONE_RULE]) {
    console.answer(`PATCH /admin/v1/abuse-rules/${id}`, (body, fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (fake.calls.at(-1)?.ifMatch !== `"${item.version}"`) {
        return problem(412, 'precondition_failed');
      }
      const refused = writeRefusal(body as Record<string, unknown>);
      if (refused) return refused;
      item.pending_approval_id = NEW_APPROVAL;
      return accepted(NEW_APPROVAL);
    });
    console.answer(`POST /admin/v1/abuse-rules/${id}/test`, (body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      if (state.testReauth && !_fake.recentlyVerified) {
        return problem(403, 'reauth_required', { permission: 'abuse_rules.read' });
      }
      if (state.testLimited) return problem(429, 'rate_limited');
      if (state.testPatternRefusal) {
        const { reason, position } = state.testPatternRefusal;
        return problem(422, 'validation', {
          errors: [
            {
              path: 'draft.pattern',
              code: 'invalid_format',
              message: `Refused (${reason}) at position ${position}`,
              reason,
              position,
            },
          ],
        });
      }
      const sent = body as { sample: string; draft?: { pattern?: string; action: string } };
      const pattern = sent.draft ? sent.draft.pattern : item.pattern;
      const action = sent.draft ? sent.draft.action : item.action;
      const own = matches(pattern, sent.sample) ? (OUTCOME[action] ?? 'no_match') : 'no_match';
      const others = rules.filter(
        (other) => other.id !== item.id && other.is_active && matches(other.pattern, sent.sample),
      );
      const keys = [...(own !== 'no_match' ? [item.key] : []), ...others.map((o) => o.key)];
      return {
        status: 200,
        json: {
          rule: own,
          rule_set: own !== 'no_match' ? own : others.length > 0 ? 'flag' : 'no_match',
          matched_rule_keys: keys,
        },
      };
    });
    console.answer(`GET /admin/v1/abuse-rules/${id}/hits`, (_body, _fake, path) => {
      const item = find(path);
      if (!item) return problem(404, 'not_found');
      const member = { user_id: HIT_MEMBER, nickname: 'Tunde', country: 'NG', erased: false };
      const erased = { user_id: null, nickname: null, country: null, erased: true };
      const items =
        item.hits_7d === 0
          ? []
          : [
              {
                id: 'hit-1',
                member,
                surface: 'message',
                action_taken: item.action,
                subject_ref: null,
                created_at: at(-15),
              },
              {
                id: 'hit-2',
                member: erased,
                surface: 'bio',
                action_taken: item.action,
                subject_ref: null,
                created_at: at(-90),
              },
            ];
      return {
        status: 200,
        json: {
          items,
          next_cursor: null,
          prev_cursor: null,
          has_more: false,
          summary: {
            by_day: items.length ? [{ day: at(0).slice(0, 10), count: 2 }] : [],
            by_surface: items.length
              ? [
                  { surface: 'message', count: 1 },
                  { surface: 'bio', count: 1 },
                ]
              : [],
            by_action: items.length ? [{ action: item.action, count: 2 }] : [],
            top_members: items.length ? [{ member, count: 1 }] : [],
          },
        },
      };
    });
  }

  /** Another admin's change was approved behind the page's back, for the 412 case. */
  const changeElsewhere = (ruleId: string) => {
    const item = rules.find((rule) => rule.id === ruleId);
    if (item) item.version += 1;
  };
  return { rules, state, changeElsewhere };
};
