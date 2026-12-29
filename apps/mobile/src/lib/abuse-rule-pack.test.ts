import {
  compilePack,
  createRulePackCalls,
  ruleRefusal,
  type AbuseRulePack,
} from './abuse-rule-pack';

// P-1194 (GAP-MOD09-12): the client rule pack and the refusal the API would give.

const PACK: AbuseRulePack = {
  version: 'v1',
  rules: [
    {
      key: 'contact_details',
      kind: 'regex',
      pattern: '(\\+?\\d[\\d\\s-]{4,20}\\d|whatsapp)',
      applies_to: ['nickname', 'bio', 'dm_note'],
      locales: [],
    },
    {
      key: 'reserved_names',
      kind: 'keyword',
      pattern: 'admin|support',
      applies_to: ['nickname', 'first_name'],
      locales: [],
    },
    {
      key: 'slur_pcm',
      kind: 'keyword',
      pattern: 'mumu',
      applies_to: ['bio', 'nickname'],
      locales: ['pcm'],
    },
  ],
};
const rules = compilePack(PACK);

describe('ruleRefusal', () => {
  test('a name the reserved rule matches is reserved', () => {
    expect(ruleRefusal(rules, 'nickname', 'en', 'Admin')).toBe('reserved');
    expect(ruleRefusal(rules, 'nickname', 'en', 'badminton')).toBeNull();
  });

  test('contact details come before any other rule', () => {
    expect(ruleRefusal(rules, 'bio', 'en', 'call 0803 123 4567')).toBe('contact_details');
    expect(ruleRefusal(rules, 'dm_note', 'en', 'my WhatsApp?')).toBe('contact_details');
    // On a name, reserved comes first, then contact details.
    expect(ruleRefusal(rules, 'nickname', 'en', 'admin whatsapp')).toBe('reserved');
    expect(ruleRefusal(rules, 'nickname', 'pcm', 'mumu whatsapp')).toBe('contact_details');
  });

  test('any other rule is not_allowed, and reserved is for names only', () => {
    expect(ruleRefusal(rules, 'bio', 'pcm', 'na mumu')).toBe('not_allowed');
    expect(
      ruleRefusal(
        compilePack({ ...PACK, rules: [{ ...PACK.rules[1]!, applies_to: ['bio'] }] }),
        'bio',
        'en',
        'admin',
      ),
    ).toBe('not_allowed');
  });

  test('a rule applies only to its surfaces and languages', () => {
    expect(ruleRefusal(rules, 'dm_note', 'en', 'admin')).toBeNull();
    expect(ruleRefusal(rules, 'bio', 'en', 'na mumu')).toBeNull();
    expect(ruleRefusal(rules, 'bio', 'pcm', 'na mumu')).toBe('not_allowed');
  });

  test('blank text and no rules say nothing', () => {
    expect(ruleRefusal(rules, 'bio', 'en', '   ')).toBeNull();
    expect(ruleRefusal([], 'bio', 'en', 'whatsapp')).toBeNull();
    const spaces = compilePack({
      version: 'v4',
      rules: [{ key: 'gaps', kind: 'regex', pattern: '\\s{2}', applies_to: ['bio'], locales: [] }],
    });
    expect(ruleRefusal(spaces, 'bio', 'en', '   ')).toBeNull();
    expect(ruleRefusal(spaces, 'bio', 'en', 'a   b')).toBe('not_allowed');
  });

  test('only the first 2,000 characters are checked, as on the API', () => {
    expect(ruleRefusal(rules, 'bio', 'en', `${'a '.repeat(1000)}whatsapp`)).toBeNull();
    expect(ruleRefusal(rules, 'bio', 'en', `${'a '.repeat(990)}whatsapp`)).toBe('contact_details');
  });
});

describe('compilePack', () => {
  test('a rule that will not compile is left to the server', () => {
    const compiled = compilePack({
      version: 'v2',
      rules: [
        { key: 'bad', kind: 'regex', pattern: '(a+)+', applies_to: ['bio'], locales: [] },
        { key: 'blank', kind: 'keyword', pattern: ' | ', applies_to: ['bio'], locales: [] },
        PACK.rules[0]!,
      ],
    });
    expect(compiled.map((rule) => rule.key)).toEqual(['contact_details']);
  });

  test('a pattern this engine throws on is skipped, not thrown', () => {
    const spy = jest.spyOn(global, 'RegExp').mockImplementationOnce(() => {
      throw new SyntaxError('unsupported');
    });
    expect(compilePack({ version: 'v3', rules: [PACK.rules[1]!] })).toEqual([]);
    spy.mockRestore();
  });
});

describe('rulePackCalls', () => {
  test('reads GET /v1/abuse-rules/pack and refuses a malformed answer', async () => {
    const GET = jest.fn(async () => ({ data: PACK as unknown }));
    await expect(createRulePackCalls({ GET }).pack()).resolves.toEqual(PACK);
    expect(GET).toHaveBeenCalledWith('/v1/abuse-rules/pack');
    GET.mockResolvedValueOnce({ data: { version: 1 } });
    await expect(createRulePackCalls({ GET }).pack()).rejects.toMatchObject({
      reason: 'bad_response',
    });
  });
});
