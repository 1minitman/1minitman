import { describe, expect, it } from 'vitest';
import {
  PAGE_SIZE,
  aliasesText,
  answerAs,
  answerFlags,
  bundledText,
  categoryText,
  createBody,
  defaultLabelKey,
  detailHeader,
  detailText,
  effectRole,
  emptyForm,
  englishLabel,
  formErrors,
  formFromRow,
  isCatalogueKind,
  keyHeader,
  lastPage,
  nextSort,
  pageRows,
  pagerText,
  parseAliases,
  changePlan,
  changesHandling,
  displayLabel,
  handlingText,
  responseText,
  textId,
  playsText,
  rowId,
  rowKey,
  rowLabelKey,
  setText,
  sortOptions,
  type AnyRow,
  type Effect,
  type Industry,
  type Language,
  type Option,
  type OptionSet,
  type Prompt,
  type ReportReason,
  type Vibe,
} from './catalogues';

const etag = '0123456789abcdef';
const prompt: Prompt = {
  id: 3,
  key: 'perfect_sunday',
  text_key: 'prompt.perfect_sunday',
  allows_text: true,
  allows_voice: true,
  sort: 30,
  is_active: true,
  etag,
};
const vibe: Vibe = {
  id: 7,
  slug: 'suya-runs',
  category: 'food',
  label_key: 'vibe.suya_runs',
  aliases: ['suya'],
  popularity: 50,
  is_active: true,
  etag,
};
const effect: Effect = {
  key: 'confetti',
  label_key: 'fx.confetti',
  animation_ref: 'fx/confetti.lottie',
  min_role: 'CLASSIC',
  plays_once: true,
  is_active: true,
  etag,
};
const option: Option = {
  id: 11,
  set_key: 'drink',
  key: 'socially',
  label_key: 'opt.drink.socially',
  sort: 20,
  is_prefer_not_to_say: false,
  is_active: true,
  etag,
};
const industry: Industry = {
  id: 5,
  slug: 'oil-gas',
  label_key: 'ind.oil_gas',
  aliases: ['energy', 'petroleum'],
  is_active: false,
  etag,
};
const set = (key: string, sort: number, change: Partial<OptionSet> = {}): OptionSet => ({
  key,
  label_key: `opt.${key}`,
  question_key: null,
  multi_select: false,
  max_select: null,
  in_profile: true,
  in_preferences: false,
  premium_only: false,
  sort,
  ...change,
});

const language: Language = {
  code: 'yo',
  name_key: 'lang.yo',
  native_name: 'Yorùbá',
  aliases: ['Yoruba'],
  is_app_locale: false,
  popularity: 90,
  is_active: true,
  etag,
};
const reasonRow: ReportReason = {
  key: 'money',
  label_key: 'report.money',
  severity: 4,
  sla_minutes: 1440,
  human_within_1h: false,
  sort: 5,
  is_active: true,
  etag,
};

/** The direct body of a change, as 03a's tests read it. */
const patchBody = (item: AnyRow, form: ReturnType<typeof formFromRow>) => {
  const plan = changePlan(item, form);
  if (plan && 'body' in plan) expect(plan.approval).toBe(false);
  return plan && 'body' in plan ? plan.body : plan;
};

const P: AnyRow = { kind: 'prompts', row: prompt };
const V: AnyRow = { kind: 'vibes', row: vibe };
const E: AnyRow = { kind: 'effects', row: effect };
const O: AnyRow = { kind: 'options', row: option };
const I: AnyRow = { kind: 'industries', row: industry };
const L: AnyRow = { kind: 'languages', row: language };
const RR: AnyRow = { kind: 'report-reasons', row: reasonRow };

describe('kinds and rows', () => {
  it('knows the seven kinds (03a and 03b), and nothing else', () => {
    expect(isCatalogueKind('vibes')).toBe(true);
    expect(isCatalogueKind('languages')).toBe(true);
    expect(isCatalogueKind('report-reasons')).toBe(true);
    expect(isCatalogueKind('option-sets')).toBe(false);
  });

  it('names the key and third columns per kind; industries have no third', () => {
    expect([keyHeader('prompts'), keyHeader('vibes'), keyHeader('options')]).toEqual([
      'admin.catalogues.column_key',
      'admin.catalogues.column_slug',
      'admin.catalogues.column_option',
    ]);
    expect(detailHeader('effects')).toBe('admin.catalogues.column_who');
    expect(detailHeader('industries')).toBeNull();
  });

  it('reads the path id, key and label key of each kind', () => {
    expect([rowId(P), rowId(E), rowId(I)]).toEqual(['3', 'confetti', '5']);
    expect([rowKey(P), rowKey(V), rowKey(I), rowKey(O)]).toEqual([
      'perfect_sunday',
      'suya-runs',
      'oil-gas',
      'socially',
    ]);
    expect([rowLabelKey(P), rowLabelKey(V)]).toEqual(['prompt.perfect_sunday', 'vibe.suya_runs']);
  });
});

describe('answer as, roles and plays', () => {
  it('maps the three choices to the two flags and back', () => {
    for (const choice of ['text', 'both', 'voice'] as const) {
      expect(answerAs(answerFlags(choice))).toBe(choice);
    }
    expect(answerFlags('voice')).toEqual({ allows_text: false, allows_voice: true });
  });

  it('reads Gold for SUPER and Premium for anything else', () => {
    expect(effectRole('SUPER')).toBe('SUPER');
    expect(effectRole('CLASSIC')).toBe('CLASSIC');
    expect(effectRole('ACTIVE')).toBe('CLASSIC');
  });

  it('says how an effect plays', () => {
    expect(playsText(true)).toBe('Plays once');
    expect(playsText(false)).toBe('Loops');
  });
});

describe('labels', () => {
  it('reads bundled English, or nothing for a key without it', () => {
    expect(bundledText('prompt.perfect_sunday')).toBeTruthy();
    expect(bundledText('prompt.no_such_key')).toBeUndefined();
  });

  it("prefers the API's English, then the bundle", () => {
    const api = new Map([['prompt.perfect_sunday', 'From the API']]);
    expect(englishLabel('prompt.perfect_sunday', api)).toBe('From the API');
    expect(englishLabel('prompt.perfect_sunday', undefined)).toBe(
      bundledText('prompt.perfect_sunday'),
    );
    expect(englishLabel('prompt.none', api)).toBeUndefined();
  });

  it('names a new label key as the seeded rows do', () => {
    expect(defaultLabelKey('prompts', 'my_key')).toBe('prompt.my_key');
    expect(defaultLabelKey('vibes', 'suya-runs')).toBe('vibe.suya_runs');
    expect(defaultLabelKey('effects', 'wink')).toBe('fx.wink');
    expect(defaultLabelKey('industries', 'oil-gas')).toBe('ind.oil_gas');
    expect(defaultLabelKey('options', 'rarely', 'drink')).toBe('opt.drink.rarely');
  });
});

describe('the third column', () => {
  const setLabel = (key: string) => `Set ${key}`;

  it('reads each kind', () => {
    expect(detailText(P, setLabel)).toBe('Text or voice');
    expect(detailText(V, setLabel)).toBe(`${categoryText('food')} · 50`);
    expect(detailText(E, setLabel)).toBe('Premium and up · Plays once');
    expect(detailText({ kind: 'effects', row: { ...effect, min_role: 'SUPER' } }, setLabel)).toBe(
      'Gold only · Plays once',
    );
    expect(detailText(O, setLabel)).toBe('Set drink');
    expect(
      detailText({ kind: 'options', row: { ...option, is_prefer_not_to_say: true } }, setLabel),
    ).toBe('Set drink · Prefer not to say');
    expect(detailText(I, setLabel)).toBe('energy, petroleum');
  });

  it("names a set with where it's used", () => {
    expect(setText(set('drink', 1), 'Drinking')).toBe('Drinking · In profile');
    expect(setText(set('x', 3, { in_profile: false }), 'Only label')).toBe('Only label');
    expect(setText(set('kids', 2, { in_preferences: true, premium_only: true }), 'Kids')).toBe(
      'Kids · In profile · In preferences · Premium only',
    );
  });

  it("sorts options by their set's order, then their own", () => {
    const sets = [set('smoke', 2), set('drink', 1)];
    const rows: Option[] = [
      { ...option, set_key: 'smoke', key: 'b', sort: 1 },
      { ...option, set_key: 'drink', key: 'z', sort: 2 },
      { ...option, set_key: 'drink', key: 'a', sort: 2 },
      { ...option, set_key: 'drink', key: 'y', sort: 1 },
      { ...option, set_key: 'gone', key: 'c', sort: 0 },
      { ...option, set_key: 'aaa', key: 'd', sort: 0 },
    ];
    expect(sortOptions(rows, sets).map((row) => `${row.set_key}.${row.key}`)).toEqual([
      'drink.y',
      'drink.a',
      'drink.z',
      'smoke.b',
      'aaa.d',
      'gone.c',
    ]);
  });
});

describe('paging', () => {
  it('pages by 50 and says so', () => {
    const rows = Array.from({ length: 120 }, (_, index) => index);
    expect(pageRows(rows, 2)).toEqual([100, 101, ...rows.slice(102)]);
    expect(lastPage(120)).toBe(2);
    expect(lastPage(0)).toBe(0);
    expect(pagerText(120, 1)).toBe('Showing 51–100 of 120');
    expect(pagerText(7, 0)).toBe('Showing 1–7 of 7 · one page');
    expect(pagerText(0, 0)).toBe('Showing 0–0 of 0 · one page');
    expect(PAGE_SIZE).toBe(50);
  });
});

describe('aliases and sort', () => {
  it('trims, drops blanks and repeats', () => {
    expect(parseAliases(' a, b ,, a,')).toEqual(['a', 'b']);
    expect(aliasesText(['a', 'b'])).toBe('a, b');
  });

  it('puts a new row after the last, within the API limit', () => {
    expect(nextSort([])).toBe(10);
    expect(nextSort([30, 10])).toBe(40);
    expect(nextSort([32760])).toBe(32767);
  });
});

describe('the form', () => {
  const reason = 'Clearer wording for members.';

  it('starts empty with the kind prefix', () => {
    expect(emptyForm('prompts').labelKey).toBe('prompt.');
    expect(emptyForm('options', 'drink').labelKey).toBe('opt.drink.');
    expect(emptyForm('options').labelKey).toBe('opt.');
  });

  it("fills from each kind's row", () => {
    expect(formFromRow(P)).toMatchObject({ key: 'perfect_sunday', answer: 'both' });
    expect(formFromRow(V)).toMatchObject({ key: 'suya-runs', aliases: 'suya', popularity: '50' });
    expect(formFromRow(E)).toMatchObject({ role: 'CLASSIC', animationRef: 'fx/confetti.lottie' });
    expect(formFromRow(O)).toMatchObject({ setKey: 'drink', preferNot: false });
    expect(formFromRow(I)).toMatchObject({ aliases: 'energy, petroleum', isActive: false });
  });

  it('checks a new row', () => {
    const fields = (kind: Parameters<typeof formErrors>[0], form: Partial<typeof base>) =>
      formErrors(kind, { ...base, ...form }, 'create').map((error) => error.field);
    const base = { ...emptyForm('prompts'), key: 'ok_key', labelKey: 'prompt.ok_key', reason };
    expect(fields('prompts', {})).toEqual([]);
    expect(fields('prompts', { key: 'Bad Key', labelKey: 'Bad', reason: 'no' })).toEqual([
      'key',
      'labelKey',
      'reason',
    ]);
    expect(formErrors('vibes', { ...base, key: 'bad_slug' }, 'create')[0]?.message).toBe(
      'admin.catalogues.error_slug',
    );
    expect(fields('options', { setKey: '' })).toEqual(['setKey']);
    expect(fields('vibes', { key: 'ok-slug', popularity: '1.5' })).toEqual(['popularity']);
    expect(fields('vibes', { key: 'ok-slug', popularity: '' })).toEqual(['popularity']);
    expect(fields('vibes', { key: 'ok-slug', popularity: '40000' })).toEqual(['popularity']);
    const many = Array.from({ length: 31 }, (_, index) => `a${index}`).join(',');
    expect(fields('industries', { key: 'ok-slug', aliases: many })).toEqual(['aliases']);
    expect(fields('effects', { animationRef: ' ' })).toEqual(['animationRef']);
    expect(fields('prompts', { labelKey: `prompt.${'a'.repeat(120)}` })).toEqual(['labelKey']);
  });

  it('does not check the key or set when editing', () => {
    const form = { ...formFromRow(O), key: 'Bad Key', setKey: '', reason };
    expect(formErrors('options', form, 'edit')).toEqual([]);
  });

  it('builds the body of a new row for each kind', () => {
    const form = { ...emptyForm('prompts'), key: 'k', labelKey: 'x.k', reason: ` ${reason} ` };
    expect(createBody('prompts', { ...form, answer: 'voice' }, 40)).toEqual({
      key: 'k',
      text_key: 'x.k',
      allows_text: false,
      allows_voice: true,
      sort: 40,
      reason,
    });
    expect(
      createBody('vibes', { ...form, category: 'music', aliases: 'a, b', popularity: '9' }, 0),
    ).toEqual({
      slug: 'k',
      category: 'music',
      label_key: 'x.k',
      aliases: ['a', 'b'],
      popularity: 9,
      reason,
    });
    expect(createBody('vibes', { ...form, popularity: 'x' }, 0)).toMatchObject({ popularity: 0 });
    expect(createBody('effects', { ...form, role: 'SUPER', animationRef: ' fx/a ' }, 0)).toEqual({
      key: 'k',
      label_key: 'x.k',
      animation_ref: 'fx/a',
      min_role: 'SUPER',
      plays_once: true,
      reason,
    });
    expect(createBody('options', { ...form, setKey: 'drink', preferNot: true }, 70)).toEqual({
      set_key: 'drink',
      key: 'k',
      label_key: 'x.k',
      sort: 70,
      is_prefer_not_to_say: true,
      reason,
    });
    expect(createBody('industries', { ...form, aliases: '' }, 0)).toEqual({
      slug: 'k',
      label_key: 'x.k',
      aliases: [],
      reason,
    });
  });

  it('sends only what changed, or nothing', () => {
    const same = (item: AnyRow) => patchBody(item, { ...formFromRow(item), reason });
    for (const item of [P, V, E, O, I]) expect(same(item)).toBeNull();
    expect(
      patchBody(P, { ...formFromRow(P), answer: 'text', labelKey: 'prompt.new', reason }),
    ).toEqual({ text_key: 'prompt.new', allows_voice: false, reason });
    expect(patchBody(P, { ...formFromRow(P), answer: 'voice', reason })).toEqual({
      allows_text: false,
      reason,
    });
    expect(
      patchBody(V, {
        ...formFromRow(V),
        category: 'music',
        aliases: 'suya, grill',
        popularity: '60',
        reason,
      }),
    ).toEqual({ category: 'music', aliases: ['suya', 'grill'], popularity: 60, reason });
    expect(patchBody(V, { ...formFromRow(V), popularity: 'x', reason })).toBeNull();
    expect(
      patchBody(E, { ...formFromRow(E), role: 'SUPER', animationRef: 'fx/b', reason }),
    ).toEqual({ min_role: 'SUPER', animation_ref: 'fx/b', reason });
    expect(patchBody(O, { ...formFromRow(O), preferNot: true, isActive: false, reason })).toEqual({
      is_active: false,
      is_prefer_not_to_say: true,
      reason,
    });
    expect(patchBody(I, { ...formFromRow(I), aliases: 'energy', isActive: true, reason })).toEqual({
      is_active: true,
      aliases: ['energy'],
      reason,
    });
    expect(patchBody(I, { ...formFromRow(I), aliases: 'petroleum, energy', reason })).toEqual({
      aliases: ['petroleum', 'energy'],
      reason,
    });
  });
});

describe('languages and report reasons (MOD-02-ADM-03b)', () => {
  const reason = 'Faster response for money scams.';

  it('names and heads them', () => {
    expect([rowId(L), rowId(RR), rowKey(L), rowLabelKey(L), rowLabelKey(RR)]).toEqual([
      'yo',
      'money',
      'yo',
      'lang.yo',
      'report.money',
    ]);
    expect([textId('languages'), textId('report-reasons'), textId('prompts')]).toEqual([
      true,
      true,
      false,
    ]);
    expect([keyHeader('languages'), keyHeader('report-reasons')]).toEqual([
      'admin.catalogues.column_code',
      'admin.catalogues.column_key',
    ]);
    expect(detailHeader('languages')).toBe('admin.catalogues.column_used_as');
    expect(detailHeader('report-reasons')).toBe('admin.catalogues.column_handling');
  });

  it('shows a language by its English, else its own name', () => {
    expect(displayLabel(L, new Map([['lang.yo', 'Yoruba (API)']]))).toBe('Yoruba (API)');
    // The bundle carries the 34 seeded language names (P-0951): English first.
    expect(displayLabel(L, undefined)).toBe('Yoruba');
    // A language the bundle has no English for shows by its own name (GAP-MOD02-121).
    expect(
      displayLabel(
        {
          kind: 'languages',
          row: { ...language, code: 'qa', name_key: 'lang.qa', native_name: 'Qaa' },
        },
        undefined,
      ),
    ).toBe('Qaa');
    expect(displayLabel(P, undefined)).toBe(bundledText('prompt.perfect_sunday'));
    expect(defaultLabelKey('languages', 'pt-BR')).toBe('lang.pt_br');
    expect(defaultLabelKey('report-reasons', 'spam')).toBe('report.spam');
  });

  it('reads their third column', () => {
    expect(detailText(L, String)).toBe('Profile only');
    expect(
      detailText({ kind: 'languages', row: { ...language, is_app_locale: true } }, String),
    ).toBe('App language');
    expect(detailText(RR, String)).toBe('4 · 24 h');
    expect(handlingText({ severity: 5, sla_minutes: 60, human_within_1h: true })).toBe(
      '5 · human within 1 h',
    );
    expect(responseText(90)).toBe('90 min');
  });

  it('fills, checks and builds a new language', () => {
    expect(formFromRow(L)).toMatchObject({
      nativeName: 'Yorùbá',
      aliases: 'Yoruba',
      popularity: '90',
    });
    const form = { ...emptyForm('languages'), key: 'pt-BR', labelKey: 'lang.pt_br', reason };
    expect(formErrors('languages', form, 'create')).toEqual([
      { field: 'nativeName', message: 'admin.catalogues.error_native' },
    ]);
    expect(formErrors('languages', { ...form, key: 'PT' }, 'create')[0]?.message).toBe(
      'admin.catalogues.error_code',
    );
    expect(
      createBody('languages', { ...form, nativeName: ' Português ', popularity: 'x' }, 0),
    ).toEqual({
      code: 'pt-BR',
      name_key: 'lang.pt_br',
      native_name: 'Português',
      aliases: [],
      popularity: 0,
      reason,
    });
  });

  it("changes a language's aliases, popularity and status, never its name", () => {
    expect(
      changePlan(L, {
        ...formFromRow(L),
        labelKey: 'lang.other',
        aliases: 'Yoruba, Yooba',
        popularity: '91',
        isActive: false,
        reason,
      }),
    ).toEqual({
      body: { is_active: false, aliases: ['Yoruba', 'Yooba'], popularity: 91, reason },
      approval: false,
    });
    expect(changePlan(L, { ...formFromRow(L), popularity: 'x', reason })).toBeNull();
  });

  it('checks severity and hours, but not a value left as the row has it', () => {
    const original = { ...formFromRow(RR), hours: '1.5' };
    const form = { ...original, reason };
    expect(formErrors('report-reasons', form, 'edit', original)).toEqual([]);
    expect(
      formErrors('report-reasons', { ...form, severity: '6', hours: '169' }, 'edit', original).map(
        (error) => error.field,
      ),
    ).toEqual(['severity', 'hours']);
    expect(formErrors('report-reasons', { ...form, hours: '0' }, 'edit', original)[0]?.field).toBe(
      'hours',
    );
  });

  it('builds a new report reason in minutes, after the last', () => {
    const form = {
      ...emptyForm('report-reasons'),
      key: 'spam',
      labelKey: 'report.spam',
      severity: '2',
      hours: '48',
      human: true,
      reason,
    };
    expect(createBody('report-reasons', form, 80)).toEqual({
      key: 'spam',
      label_key: 'report.spam',
      severity: 2,
      sla_minutes: 2880,
      human_within_1h: true,
      sort: 80,
      reason,
    });
    expect(createBody('report-reasons', { ...form, severity: 'x', hours: 'y' }, 0)).toMatchObject({
      severity: 3,
      sla_minutes: 1440,
    });
  });

  it('sends handling alone as a request, refuses it mixed with other changes', () => {
    const base = { ...formFromRow(RR), reason };
    expect(changesHandling(RR, base)).toBe(false);
    expect(changesHandling(P, base)).toBe(false);
    expect(changePlan(RR, { ...base, severity: '5', hours: '1', human: true })).toEqual({
      body: { severity: 5, sla_minutes: 60, human_within_1h: true, reason },
      approval: true,
    });
    expect(changesHandling(RR, { ...base, hours: '12' })).toBe(true);
    expect(changePlan(RR, { ...base, hours: '12', isActive: false })).toEqual({ mixed: true });
    expect(changePlan(RR, { ...base, labelKey: 'report.cash', isActive: false })).toEqual({
      body: { label_key: 'report.cash', is_active: false, reason },
      approval: false,
    });
    expect(changePlan(RR, { ...base, severity: 'x', hours: 'y' })).toBeNull();
  });
});
