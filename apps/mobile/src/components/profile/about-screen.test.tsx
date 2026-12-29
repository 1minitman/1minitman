import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import AboutYou from '@/app/profile/about';
import { rulePackCalls, type AbuseRulePack } from '@/lib/abuse-rule-pack';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { profileCalls, type Profile } from '@/lib/profile';
import { settingsCalls, type Me } from '@/lib/settings';

// MOD-04-MOB-01c (P-0665): PM3 against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));
jest.mock('@/lib/settings', () => ({
  ...jest.requireActual('@/lib/settings'),
  settingsCalls: {
    me: jest.fn(),
    settings: jest.fn(),
    update: jest.fn(),
    signInMethods: jest.fn(),
  },
}));
jest.mock('@/lib/profile', () => ({
  ...jest.requireActual('@/lib/profile'),
  profileCalls: {
    entitlements: jest.fn(),
    reorder: jest.fn(),
    updateProfile: jest.fn(),
    setNickname: jest.fn(),
  },
}));

// The hook reads `rulePackCalls` itself, so the stand-in goes on that object.
const pack = jest.spyOn(rulePackCalls, 'pack');
const NO_RULES: AbuseRulePack = { version: 'v0', rules: [] };
const RULES: AbuseRulePack = {
  version: 'v1',
  rules: [
    {
      key: 'contact_details',
      kind: 'regex',
      pattern: '(\\+?\\d[\\d\\s-]{4,20}\\d|whatsapp)',
      applies_to: ['bio'],
      locales: [],
    },
    {
      key: 'reserved_names',
      kind: 'keyword',
      pattern: 'admin|support',
      applies_to: ['nickname'],
      locales: [],
    },
  ],
};
const me = jest.mocked(settingsCalls.me);
const calls = jest.mocked(profileCalls);
const PROFILE = {
  nickname: 'Ada',
  nickname_next_change_at: null,
  intention: 'long_term',
  bio: 'Books and jollof.',
  version: 4,
} as Profile;
const meWith = (profile: Partial<Profile> = {}) =>
  ({ id: '0190f0f0-0000-7000-8000-0000000000a1', profile: { ...PROFILE, ...profile } }) as Me;
const refusal = (reason: string, status: number, fields: AppError['fields'] = []) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields,
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });

const withQueries = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <AboutYou />
    </QueryClientProvider>,
  );
};
const save = () => act(async () => fireEvent.press(screen.getByTestId('pm3.save')));
const disabled = () => screen.getByTestId('pm3.save').props.accessibilityState?.disabled;

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  me.mockResolvedValue(meWith());
  pack.mockResolvedValue(NO_RULES);
  calls.updateProfile.mockImplementation(
    async (_version, change) =>
      ({
        ...PROFILE,
        ...change,
        version: 5,
      }) as Profile,
  );
  calls.setNickname.mockResolvedValue();
});

describe('PM3 Bio, nickname and intention', () => {
  it('starts from the profile; with nothing changed Save is off', async () => {
    await withQueries();
    expect(await screen.findByDisplayValue('Books and jollof.')).toBeOnTheScreen();
    expect(screen.getByDisplayValue('Ada')).toBeOnTheScreen();
    expect(screen.getByTestId('pm3.intention.long_term').props.accessibilityState).toMatchObject({
      checked: true,
    });
    expect(screen.getByText('17 / 300')).toBeOnTheScreen();
    expect(disabled()).toBe(true);
  });

  it('saves the bio and intention with If-Match on the version read, then goes back', async () => {
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Books.');
    await fireEvent.press(screen.getByTestId('pm3.intention.friends'));
    expect(disabled()).toBe(false);
    await save();
    expect(calls.updateProfile).toHaveBeenCalledWith(4, { bio: 'Books.', intention: 'friends' });
    expect(calls.setNickname).not.toHaveBeenCalled();
    expect(mockRouter.back).toHaveBeenCalled();
  });

  it('an emptied bio is cleared; a new nickname goes through its own call', async () => {
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), '   ');
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), ' Adaeze ');
    await save();
    expect(calls.updateProfile).toHaveBeenCalledWith(4, { bio: null });
    expect(calls.setNickname).toHaveBeenCalledWith('Adaeze');
  });

  it('only the nickname changed: no profile write', async () => {
    await withQueries();
    await screen.findByDisplayValue('Ada');
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Adaeze');
    await save();
    expect(calls.updateProfile).not.toHaveBeenCalled();
    expect(calls.setNickname).toHaveBeenCalledWith('Adaeze');
  });

  it('a contact detail in the bio is shown on the field, and the form stays', async () => {
    calls.updateProfile.mockRejectedValue(
      refusal('validation', 422, [{ path: 'bio', code: 'contact_details', message: 'x' }]),
    );
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Call 0803 000 0000');
    await save();
    expect(await screen.findByText('Remove contact details from your bio.')).toBeOnTheScreen();
    expect(mockRouter.back).not.toHaveBeenCalled();
    // Typing again clears the field's error.
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Books.');
    expect(screen.queryByText('Remove contact details from your bio.')).toBeNull();
  });

  it('a taken nickname is shown on the field; another refusal above the form', async () => {
    calls.setNickname.mockRejectedValueOnce(
      refusal('validation', 422, [{ path: 'nickname', code: 'reserved', message: 'x' }]),
    );
    await withQueries();
    await screen.findByDisplayValue('Ada');
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Admin');
    await save();
    expect(
      await screen.findByText("That nickname isn't available. Try another."),
    ).toBeOnTheScreen();

    calls.setNickname.mockRejectedValueOnce(refusal('nickname_unavailable', 409));
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Ade');
    await save();
    expect(await screen.findByTestId('pm3.error')).toHaveTextContent(
      'Someone else is using that nickname. Try another.',
    );
  });

  it('a 409 cooldown on the nickname says its next change date on the field, not a code message (P-1012)', async () => {
    calls.setNickname.mockRejectedValueOnce(
      new AppError({ ...refusal('cooldown', 409), until: '2027-01-08T00:00:00.000Z' }),
    );
    await withQueries();
    await screen.findByDisplayValue('Ada');
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Adaeze');
    await save();
    expect(screen.getByTestId('pm3.nickname.error')).toHaveTextContent(/change it again on/);
    expect(screen.queryByTestId('pm3.error')).toBeNull();
  });

  it('during the cooldown the nickname is read-only and shows its next change date', async () => {
    me.mockResolvedValue(meWith({ nickname_next_change_at: '2099-01-09T10:00:00.000Z' }));
    await withQueries();
    const nickname = await screen.findByDisplayValue('Ada');
    expect(nickname.props.editable).toBe(false);
    expect(screen.getByText('You can change it again on 9 January')).toBeOnTheScreen();
  });

  it('a stale version offers Reload, which reads the profile again and starts over', async () => {
    calls.updateProfile.mockRejectedValueOnce(refusal('precondition_failed', 412));
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Mine.');
    await save();
    expect(await screen.findByTestId('pm3.stale')).toBeOnTheScreen();
    expect(disabled()).toBe(true);
    me.mockResolvedValue(meWith({ bio: 'Theirs.', version: 6 }));
    await act(async () => fireEvent.press(screen.getByTestId('pm3.reload')));
    expect(await screen.findByDisplayValue('Theirs.')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm3.stale')).toBeNull();
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Mine.');
    await save();
    expect(calls.updateProfile).toHaveBeenLastCalledWith(6, { bio: 'Mine.' });
  });

  it('a bio over 300 is flagged and cannot be saved', async () => {
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'x'.repeat(301));
    expect(screen.getByText('Bio can have at most 300 characters.')).toBeOnTheScreen();
    expect(disabled()).toBe(true);
  });

  it('saving shows on the button; offline it cannot save', async () => {
    let finish: (value: Profile) => void = () => {};
    calls.updateProfile.mockReturnValueOnce(new Promise<Profile>((done) => (finish = done)));
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Books.');
    await act(async () => {
      await fireEvent.press(screen.getByTestId('pm3.save'));
    });
    expect(screen.getByText('Saving…')).toBeOnTheScreen();
    await act(async () => finish({ ...PROFILE, bio: 'Books.', version: 5 }));
    await waitFor(() => expect(mockRouter.back).toHaveBeenCalled());

    await act(async () => useNetworkStore.setState({ online: false }));
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Books again.');
    expect(screen.getByTestId('pm3.offline')).toBeOnTheScreen();
    expect(disabled()).toBe(true);
  });

  it('loads with a skeleton', async () => {
    me.mockReturnValue(new Promise<Me>(() => {}));
    await withQueries();
    expect(screen.getByTestId('pm3.loading')).toBeOnTheScreen();
  });

  it('a failed read says so', async () => {
    me.mockRejectedValue(refusal('dependency_unavailable', 503));
    await withQueries();
    expect(await screen.findByTestId('pm3.error')).toBeOnTheScreen();
    expect(screen.queryByTestId('pm3.loading')).toBeNull();
  });
});

// P-1194 (GAP-MOD09-12): the client rule pack says what the API would refuse, as it is typed.
describe('PM3 with the client rule pack', () => {
  it('a reserved nickname says so on the field and cannot be saved', async () => {
    pack.mockResolvedValue(RULES);
    await withQueries();
    await screen.findByDisplayValue('Ada');
    await waitFor(() => expect(pack).toHaveBeenCalled());
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Admin');
    expect(
      await screen.findByText("That nickname isn't available. Try another."),
    ).toBeOnTheScreen();
    expect(disabled()).toBe(true);
    await save();
    expect(calls.setNickname).not.toHaveBeenCalled();

    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Adaeze');
    expect(screen.queryByText("That nickname isn't available. Try another.")).toBeNull();
    expect(disabled()).toBe(false);
  });

  it('contact details in a changed bio say so and cannot be saved', async () => {
    pack.mockResolvedValue(RULES);
    await withQueries();
    await screen.findByDisplayValue('Books and jollof.');
    await waitFor(() => expect(pack).toHaveBeenCalled());
    await fireEvent.changeText(screen.getByTestId('pm3.bio'), 'Books. WhatsApp me');
    expect(await screen.findByText('Remove contact details from your bio.')).toBeOnTheScreen();
    expect(disabled()).toBe(true);
    await save();
    expect(calls.updateProfile).not.toHaveBeenCalled();
  });

  it('a field not being changed is not checked', async () => {
    pack.mockResolvedValue(RULES);
    me.mockResolvedValue(meWith({ nickname: 'Admin', bio: 'whatsapp' }));
    await withQueries();
    await screen.findByDisplayValue('whatsapp');
    await waitFor(() => expect(pack).toHaveBeenCalled());
    await fireEvent.press(screen.getByTestId('pm3.intention.friends'));
    expect(screen.queryByText(/Remove contact details|isn't available/)).toBeNull();
    await save();
    expect(calls.updateProfile).toHaveBeenCalledWith(4, { intention: 'friends' });
  });

  it('without the pack the API decides', async () => {
    pack.mockRejectedValue(refusal('network', 0));
    await withQueries();
    await screen.findByDisplayValue('Ada');
    await waitFor(() => expect(pack).toHaveBeenCalled());
    await fireEvent.changeText(screen.getByTestId('pm3.nickname'), 'Admin');
    expect(disabled()).toBe(false);
    await save();
    expect(calls.setNickname).toHaveBeenCalledWith('Admin');
  });
});
