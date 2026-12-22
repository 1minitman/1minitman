import { problem, type FakeConsole } from './console-api';
import { CASE_REASONS } from './safety-cases';

// The safety macros page (P-0790) on the fake API: a few made-up macros; create, change and
// delete as MOD-09-API-09c answers them. `If-Match` is the macro's `updated_at` itself, quoted
// (the safety catalogue's ETag); a name in use is 409 `duplicate`; a macro a decision used is kept
// and deactivated on delete. The reasons come from P-0807's list (open to macros.manage, P-0819).

export const FIRST_MACRO = '0191a2b3-c4d5-7e6f-8a9b-9b1000000001';
export const USED_MACRO = '0191a2b3-c4d5-7e6f-8a9b-9b1000000002';
export const OFF_MACRO = '0191a2b3-c4d5-7e6f-8a9b-9b1000000003';
export const NEW_SAFETY_MACRO = '0191a2b3-c4d5-7e6f-8a9b-9b1000000099';

type Macro = Record<string, unknown> & {
  id: string;
  name: string;
  is_active: boolean;
  updated_at: string;
};

export const answerSafetyMacros = (console: FakeConsole) => {
  let clock = Date.parse('2026-12-20T10:00:00Z');
  const tick = () => {
    clock += 1000;
    return `${new Date(clock).toISOString().slice(0, 19)}.123456Z`;
  };
  const make = (over: Partial<Macro> & Pick<Macro, 'id' | 'name'>): Macro => ({
    domain: 'safety',
    case_kinds: ['report'],
    decision: 'suspend',
    reason_code: 'harassment',
    member_message_key: null,
    duration_hours: 72,
    restriction_scope: null,
    note_template: 'Reported as {public_ref}',
    is_active: true,
    updated_at: tick(),
    ...over,
  });
  const macros: Macro[] = [
    make({ id: FIRST_MACRO, name: 'Harassment, first suspension' }),
    make({
      id: USED_MACRO,
      name: 'Under-18 ban',
      decision: 'ban',
      reason_code: 'minor',
      duration_hours: null,
      note_template: null,
    }),
    make({ id: OFF_MACRO, name: 'Old warning', decision: 'warn', is_active: false }),
  ];
  /** Macros a decision has used: deleting one deactivates it instead. */
  const used = new Set([USED_MACRO]);
  const etagOf = (item: Macro) => `"${item.updated_at}"`;

  console.answer('GET /admin/v1/cases/reasons', () => ({
    status: 200,
    json: { items: CASE_REASONS },
  }));
  console.answer('GET /admin/v1/macros', (_body, _state, _path, query) => {
    const active = query.get('active');
    const items = macros
      .filter((item) => active === null || String(item.is_active) === active)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { status: 200, json: { items } };
  });
  console.answer('POST /admin/v1/macros', (body) => {
    const { reason: _reason, ...fields } = body as Record<string, unknown> & { reason: string };
    if (macros.some((item) => item.name === fields.name)) return problem(409, 'duplicate');
    const added = make({
      id: NEW_SAFETY_MACRO,
      name: String(fields.name),
      member_message_key: null,
      duration_hours: null,
      restriction_scope: null,
      note_template: null,
      ...fields,
    });
    macros.push(added);
    return { status: 201, json: added, headers: { etag: etagOf(added) } };
  });
  for (const id of [FIRST_MACRO, USED_MACRO, OFF_MACRO, NEW_SAFETY_MACRO]) {
    console.answer(`PATCH /admin/v1/macros/${id}`, (body, state, path) => {
      const item = macros.find((macro) => path.endsWith(macro.id));
      if (!item) return problem(404, 'not_found');
      if (state.calls.at(-1)?.ifMatch !== etagOf(item)) return problem(412, 'precondition_failed');
      const { reason: _reason, ...fields } = body as Record<string, unknown> & { reason: string };
      if (
        fields.name !== undefined &&
        macros.some((other) => other.id !== item.id && other.name === fields.name)
      ) {
        return problem(409, 'duplicate');
      }
      Object.assign(item, fields, { updated_at: tick() });
      return { status: 200, json: item, headers: { etag: etagOf(item) } };
    });
    console.answer(`DELETE /admin/v1/macros/${id}`, (_body, _state, path) => {
      const index = macros.findIndex((item) => path.endsWith(item.id));
      if (index < 0) return problem(404, 'not_found');
      const item = macros[index]!;
      if (used.has(item.id)) {
        item.is_active = false;
        item.updated_at = tick();
      } else {
        macros.splice(index, 1);
      }
      return { status: 204 };
    });
  }
  /** Another admin changes a macro behind the page's back, for the 412 case. */
  const changeElsewhere = (macroId: string) => {
    const item = macros.find((macro) => macro.id === macroId);
    if (item) {
      item.note_template = 'Changed elsewhere';
      item.updated_at = tick();
    }
  };
  return { macros, changeElsewhere };
};
