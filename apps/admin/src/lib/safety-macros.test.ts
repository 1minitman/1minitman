import { describe, expect, it } from 'vitest';
import type { CaseReason, SafetyMacro } from './case-decide';
import {
  emptySafetyMacroForm,
  safetyMacroCreate,
  safetyMacroErrors,
  safetyMacroEtag,
  safetyMacroForm,
  safetyMacroPatch,
  safetyMacroSearch,
} from './safety-macros';

const REASONS: CaseReason[] = [
  {
    code: 'harassment',
    category: 'harass',
    label_key: 'reasons.harassment',
    member_message_key: 'sanction.message.harassment',
    is_permanent: false,
    allowed_actions: ['dismiss', 'warn', 'restrict', 'suspend', 'ban', 'escalate'],
  },
  {
    code: 'minor',
    category: 'minor',
    label_key: 'reasons.minor',
    member_message_key: 'sanction.message.minor',
    is_permanent: true,
    allowed_actions: ['dismiss', 'ban', 'escalate'],
  },
];

const MACRO: SafetyMacro = {
  id: '0191a2b3-c4d5-7e6f-8a9b-9b0000000001',
  domain: 'safety',
  name: 'Harassment, first suspension',
  case_kinds: ['report', 'safety_escalation'],
  decision: 'suspend',
  reason_code: 'harassment',
  member_message_key: null,
  duration_hours: 72,
  restriction_scope: null,
  note_template: 'Reported as {public_ref}',
  is_active: true,
  updated_at: '2026-12-20T10:00:00.123456Z',
};

const valid = () => ({
  ...emptySafetyMacroForm(),
  name: 'Spam, restrict',
  caseKinds: ['report'] as never,
  decision: 'restrict' as const,
  reasonCode: 'harassment',
  durationHours: '24',
  scope: ['spotlight', 'discovery'] as never,
  reason: 'A standard response for spam',
});

describe('safety macros (P-0790)', () => {
  it('the URL keeps the state filter and the macro in the editor', () => {
    expect(safetyMacroSearch({ active: 'false', edit: 'new' })).toEqual({
      active: false,
      edit: 'new',
    });
    expect(safetyMacroSearch({ active: 'maybe', edit: '' })).toEqual({});
  });

  it('a macro needs a name, a decision, a reason that allows it and the admin’s reason', () => {
    expect(safetyMacroErrors(emptySafetyMacroForm(), REASONS)).toEqual([
      'name',
      'decision',
      'reason',
    ]);
    expect(safetyMacroErrors(valid(), REASONS)).toEqual([]);
    // Rule 15 in the editor too: a minor reason is never a restriction.
    expect(safetyMacroErrors({ ...valid(), reasonCode: 'minor' }, REASONS)).toEqual([
      'reason_code',
    ]);
    expect(safetyMacroErrors({ ...valid(), durationHours: '0' }, REASONS)).toEqual(['duration']);
    expect(safetyMacroErrors({ ...valid(), memberMessageKey: 'Not A Key' }, REASONS)).toEqual([
      'member_message_key',
    ]);
    expect(safetyMacroErrors({ ...valid(), memberMessageKey: 'sanction.custom' }, REASONS)).toEqual(
      [],
    );
  });

  it('create leaves out what is empty; the scope and kinds go in the contract’s order', () => {
    expect(safetyMacroCreate(valid())).toEqual({
      name: 'Spam, restrict',
      case_kinds: ['report'],
      decision: 'restrict',
      reason_code: 'harassment',
      duration_hours: 24,
      restriction_scope: ['discovery', 'spotlight'],
      is_active: true,
      reason: 'A standard response for spam',
    });
    // A dismiss takes no length or scope, whatever the form still holds.
    expect(safetyMacroCreate({ ...valid(), decision: 'dismiss' })).not.toHaveProperty(
      'duration_hours',
    );
  });

  it('a change sends only what changed, a cleared field as null, or nothing at all', () => {
    const form = { ...safetyMacroForm(MACRO), reason: 'Tighter wording' };
    expect(safetyMacroPatch(MACRO, form)).toBeNull();
    expect(safetyMacroPatch(MACRO, { ...form, durationHours: '' })).toEqual({
      duration_hours: null,
      reason: 'Tighter wording',
    });
    expect(
      safetyMacroPatch(MACRO, { ...form, noteTemplate: '', active: false, name: ' New name ' }),
    ).toEqual({
      name: 'New name',
      note_template: null,
      is_active: false,
      reason: 'Tighter wording',
    });
    // The kinds in another order are the same kinds.
    expect(
      safetyMacroPatch(MACRO, { ...form, caseKinds: ['safety_escalation', 'report'] }),
    ).toBeNull();
  });

  it('If-Match is the macro’s updated_at as the API gave it, quoted', () => {
    expect(safetyMacroEtag(MACRO)).toBe('"2026-12-20T10:00:00.123456Z"');
  });
});
