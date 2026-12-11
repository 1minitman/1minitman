import { AdminFlagCreateSchema, AdminFlagPatchSchema } from '@1minitman/contracts';
import { describe, expect, test } from 'vitest';
import {
  canKill,
  compareVersions,
  countryCodes,
  createBody,
  draftRules,
  filterFlags,
  flagDraft,
  flagErrors,
  killBody,
  newFlagDraft,
  patchBody,
  platformLabel,
  rulePhrases,
  sortFlags,
  whoGetsIt,
  type Flag,
  type FlagDraft,
} from './flags';

const flag = (change: Partial<Flag> = {}): Flag => ({
  key: 'locale.fr',
  description: 'French app text.',
  enabled: true,
  rollout_percent: 10,
  rules: {},
  is_kill_switch: false,
  overrides_count: 0,
  updated_by: null,
  updated_at: '2026-11-17T09:40:00.000Z',
  ...change,
});

const draft = (change: Partial<FlagDraft> = {}): FlagDraft => ({
  ...newFlagDraft(),
  key: 'chat.voice_notes',
  description: 'Voice notes in chat.',
  reason: 'Start the voice notes test.',
  ...change,
});

describe('the list', () => {
  const flags = [
    flag({ key: 'spotlight.enabled', is_kill_switch: true }),
    flag({ key: 'locale.fr', enabled: false }),
    flag({ key: 'chat.voice_notes' }),
  ];

  test('sorts by key, A to Z, without changing the list it was given', () => {
    expect(sortFlags(flags).map((item) => item.key)).toEqual([
      'chat.voice_notes',
      'locale.fr',
      'spotlight.enabled',
    ]);
    expect(flags[0]?.key).toBe('spotlight.enabled');
    expect(sortFlags([flag({ key: 'a' }), flag({ key: 'a' })])).toHaveLength(2);
  });

  test('filters All, On, Off and Kill switches', () => {
    const keys = (filter: Parameters<typeof filterFlags>[1]) =>
      filterFlags(flags, filter).map((item) => item.key);
    expect(keys('all')).toHaveLength(3);
    expect(keys('on')).toEqual(['spotlight.enabled', 'chat.voice_notes']);
    expect(keys('off')).toEqual(['locale.fr']);
    expect(keys('kill')).toEqual(['spotlight.enabled']);
  });

  test('offers "Turn off now" only on a kill switch that is on', () => {
    expect(canKill({ enabled: true, is_kill_switch: true })).toBe(true);
    expect(canKill({ enabled: false, is_kill_switch: true })).toBe(false);
    expect(canKill({ enabled: true, is_kill_switch: false })).toBe(false);
  });

  test('names the platforms, and keeps an unknown one as it is', () => {
    expect(platformLabel('ios')).toBe('iOS');
    expect(platformLabel('android')).toBe('Android');
    expect(platformLabel('web')).toBe('Web');
    expect(platformLabel('tv')).toBe('tv');
  });

  test('says the rules in the board order, every field optional', () => {
    expect(rulePhrases({})).toEqual([]);
    expect(
      rulePhrases({
        platforms: ['ios', 'android'],
        app_version: { min: '1.3.0' },
        countries: ['NG'],
        roles: ['ACTIVE'],
      }),
    ).toEqual([
      'Platform: iOS, Android',
      'App version 1.3.0 to latest',
      'Country: NG',
      'Member role: ACTIVE',
    ]);
    expect(rulePhrases({ app_version: { max: '2.0.0' } })).toEqual(['App version any to 2.0.0']);
    // Anything not in the rules' shape is left out rather than shown wrong.
    expect(rulePhrases({ app_version: 'x', platforms: 'ios', countries: [3] })).toEqual([]);
  });

  test('says who gets it: nobody when off, the share and the rules when on', () => {
    expect(whoGetsIt(flag({ enabled: false }))).toBe('Nobody while it is off');
    expect(whoGetsIt(flag({ rollout_percent: 100 }))).toBe('100% of everyone');
    expect(whoGetsIt(flag({ rules: { countries: ['NG', 'GH'] } }))).toBe('10% · Country: NG, GH');
  });
});

describe('the editor draft', () => {
  test('starts a new flag off, at 0%, for everyone, not a kill switch', () => {
    expect(newFlagDraft()).toMatchObject({
      enabled: false,
      rollout: '0',
      platforms: [],
      isKillSwitch: false,
      roles: [],
    });
  });

  test('reads a flag into the form, role rules carried as they are', () => {
    expect(
      flagDraft(
        flag({
          rules: {
            platforms: ['ios', 'tv'],
            countries: ['NG'],
            app_version: { min: '1.3.0', max: '2.0.0' },
            roles: ['ACTIVE', 'SUPER'],
          },
          is_kill_switch: true,
        }),
      ),
    ).toEqual({
      key: 'locale.fr',
      description: 'French app text.',
      enabled: true,
      rollout: '10',
      platforms: ['ios'],
      countries: 'NG',
      versionMin: '1.3.0',
      versionMax: '2.0.0',
      isKillSwitch: true,
      reason: '',
      roles: ['ACTIVE', 'SUPER'],
    });
  });

  test('reads country codes split by commas or spaces, in capitals', () => {
    expect(countryCodes(' ng, gh  ke,')).toEqual(['NG', 'GH', 'KE']);
    expect(countryCodes('')).toEqual([]);
  });

  test('compares app versions part by part', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.2.0', '1.3.0')).toBeLessThan(0);
    expect(compareVersions('2.0.0', '2.0.0')).toBe(0);
    expect(compareVersions('2.0', '2.0.0')).toBe(0);
  });

  test('turns the draft into rules the contract accepts, leaving out what is empty', () => {
    expect(draftRules(draft())).toEqual({});
    const rules = draftRules(
      draft({
        platforms: ['android', 'ios'],
        countries: 'ng',
        versionMin: '1.3.0',
        roles: ['ACTIVE'],
      }),
    );
    expect(rules).toEqual({
      platforms: ['ios', 'android'],
      countries: ['NG'],
      roles: ['ACTIVE'],
      app_version: { min: '1.3.0' },
    });
    expect(draftRules(draft({ versionMax: '2.0.0' }))).toEqual({ app_version: { max: '2.0.0' } });
  });
});

describe('what to fix', () => {
  const fields = (value: FlagDraft, mode: 'create' | 'edit' = 'create') =>
    flagErrors(value, mode).map((error) => error.field);

  test('a full draft has nothing to fix', () => {
    expect(fields(draft())).toEqual([]);
  });

  test('the key only when making a flag, by the contract pattern', () => {
    expect(fields(draft({ key: 'Locale FR' }))).toEqual(['key']);
    expect(fields(draft({ key: 'x' }))).toEqual(['key']);
    expect(fields(draft({ key: 'Locale FR' }), 'edit')).toEqual([]);
  });

  test('a description of 1 to 500 characters', () => {
    expect(fields(draft({ description: '  ' }))).toEqual(['description']);
    expect(fields(draft({ description: 'x'.repeat(501) }))).toEqual(['description']);
    expect(fields(draft({ description: 'x'.repeat(500) }))).toEqual([]);
  });

  test('a whole share from 0 to 100', () => {
    expect(fields(draft({ rollout: '101' }))).toEqual(['rollout']);
    expect(fields(draft({ rollout: '10.5' }))).toEqual(['rollout']);
    expect(fields(draft({ rollout: '' }))).toEqual(['rollout']);
    expect(fields(draft({ rollout: ' 100 ' }))).toEqual([]);
  });

  test('two-letter country codes', () => {
    expect(fields(draft({ countries: 'Nigeria' }))).toEqual(['countries']);
    expect(fields(draft({ countries: 'ng, gh' }))).toEqual([]);
  });

  test('versions as three numbers, "to" no earlier than "from"', () => {
    expect(fields(draft({ versionMin: '1.3' }))).toEqual(['version']);
    expect(fields(draft({ versionMax: 'latest' }))).toEqual(['version']);
    const order = flagErrors(draft({ versionMin: '1.3.0', versionMax: '1.2.0' }), 'create');
    expect(order).toEqual([{ field: 'version', message: 'admin.flags.error_version_order' }]);
    expect(fields(draft({ versionMin: '1.3.0', versionMax: '1.3.0' }))).toEqual([]);
  });

  test('a reason of 5 to 2,000 characters', () => {
    expect(fields(draft({ reason: 'ok' }))).toEqual(['reason']);
    expect(fields(draft({ reason: 'x'.repeat(2001) }))).toEqual(['reason']);
  });
});

describe('the requests', () => {
  test('a new flag is the whole draft, trimmed, and the contract takes it', () => {
    const body = createBody(
      draft({
        key: ' chat.voice_notes ',
        description: ' Voice notes. ',
        enabled: true,
        rollout: '25',
        platforms: ['ios'],
        isKillSwitch: true,
        reason: ' Start the test. ',
      }),
    );
    expect(body).toEqual({
      key: 'chat.voice_notes',
      description: 'Voice notes.',
      enabled: true,
      rollout_percent: 25,
      rules: { platforms: ['ios'] },
      is_kill_switch: true,
      reason: 'Start the test.',
    });
    expect(AdminFlagCreateSchema.safeParse(body).success).toBe(true);
    expect(createBody(draft({ rollout: 'x' })).rollout_percent).toBe(0);
  });

  test('a change sends only what changed, with the reason', () => {
    const current = flag();
    expect(patchBody(flagDraft(current), current)).toBeUndefined();
    const body = patchBody(
      { ...flagDraft(current), rollout: '20', reason: ' More French. ' },
      current,
    );
    expect(body).toEqual({ rollout_percent: 20, reason: 'More French.' });
    expect(AdminFlagPatchSchema.safeParse(body).success).toBe(true);
    expect(
      patchBody({ ...flagDraft(current), enabled: false, description: 'New words.' }, current),
    ).toEqual({ description: 'New words.', enabled: false, reason: '' });
    expect(patchBody({ ...flagDraft(current), rollout: 'x' }, current)).toBeUndefined();
  });

  test('role rules are sent back exactly as they were when another rule changes (GAP-MOD02-47)', () => {
    const current = flag({
      rules: { roles: ['ACTIVE', 'SUPER'], countries: ['NG'], app_version: { min: '1.3.0' } },
    });
    // Unchanged, in another key order: nothing to send.
    expect(patchBody(flagDraft(current), current)).toBeUndefined();
    const body = patchBody(
      { ...flagDraft(current), countries: 'NG, GH', reason: 'Add Ghana.' },
      current,
    );
    expect(body?.rules).toEqual({
      roles: ['ACTIVE', 'SUPER'],
      countries: ['NG', 'GH'],
      app_version: { min: '1.3.0' },
    });
    expect(AdminFlagPatchSchema.safeParse(body).success).toBe(true);
  });

  test('a rule removed is a change to the rules', () => {
    const current = flag({ rules: { platforms: ['ios'] } });
    expect(
      patchBody({ ...flagDraft(current), platforms: [], reason: 'All platforms.' }, current),
    ).toEqual({ rules: {}, reason: 'All platforms.' });
    const versions = flag({ rules: { app_version: { min: '1.0.0', max: '2.0.0' } } });
    expect(
      patchBody({ ...flagDraft(versions), versionMax: '', reason: 'No upper bound.' }, versions)
        ?.rules,
    ).toEqual({ app_version: { min: '1.0.0' } });
  });

  test('the kill is enabled false alone, with the reason (rule 7)', () => {
    const body = killBody('  Stopping while we check. ');
    expect(body).toEqual({ enabled: false, reason: 'Stopping while we check.' });
    expect(AdminFlagPatchSchema.safeParse(body).success).toBe(true);
  });
});
