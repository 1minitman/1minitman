import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';
import GroupAboutScreen from '@/app/group/[id]/about';
import { AppError } from '@/lib/errors';
import { groupAboutCalls } from '@/lib/group-about';
import { groupRoomCalls } from '@/lib/group-room';
import { GID, ME, OTHER, detail, membership } from '@/lib/group-room.test-support';
import { useNetworkStore } from '@/lib/network';

// MOD-12-MOB-04 (P-0869): D13A against a stand-in API and router.
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ id: '0190f0f0-0000-7000-8000-00000000a001' }),
  Stack: { Screen: () => null },
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/group-room', () => ({
  ...jest.requireActual('@/lib/group-room'),
  groupRoomCalls: { detail: jest.fn() },
}));
jest.mock('@/lib/group-about', () => ({
  ...jest.requireActual('@/lib/group-about'),
  groupAboutCalls: {
    members: jest.fn(),
    mute: jest.fn(),
    leave: jest.fn(),
    candidates: jest.fn(),
    invite: jest.fn(),
  },
}));

const about = jest.mocked(groupAboutCalls);
const room = jest.mocked(groupRoomCalls);
const THIRD = '0190f0f0-0000-7000-8000-00000000b003';
const person = (userId: string, nickname: string | null, role: 'owner' | 'admin' | 'member') => ({
  user_id: userId,
  nickname,
  photo_url: null,
  role,
  status: 'active' as const,
  joined_at: '2026-12-01T10:00:00.000Z',
  requested_at: null,
});
const page = <T,>(items: T[], over: { next_cursor?: string | null; has_more?: boolean } = {}) => ({
  items,
  next_cursor: null,
  has_more: false,
  ...over,
});
const problem = (reason: string, status: number) =>
  new AppError({
    reason,
    status,
    requestId: 'req-1',
    retry: 'never',
    fields: [],
    upsell: null,
    until: null,
    retryAfterSeconds: null,
  });
const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(() => new Promise((r) => setTimeout(r, 0)));
};
let client: QueryClient;
const open = async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  await render(
    <QueryClientProvider client={client}>
      <GroupAboutScreen />
    </QueryClientProvider>,
  );
  await flush();
};

afterEach(() => client?.clear());
beforeEach(() => {
  jest.clearAllMocks();
  useNetworkStore.setState({ online: true });
  room.detail.mockResolvedValue(detail());
  about.members.mockResolvedValue(
    page([
      person(OTHER, 'Amaka', 'owner'),
      person(ME, 'Me', 'member'),
      person(THIRD, null, 'admin'),
    ]),
  );
  about.candidates.mockResolvedValue(
    page([
      { user_id: OTHER, nickname: 'Amaka', photo_url: null },
      { user_id: THIRD, nickname: 'Tunde', photo_url: null },
    ]),
  );
});

describe('D13A for a member', () => {
  it('a group of one says "1 member" (P-1085)', async () => {
    room.detail.mockResolvedValue(detail({ member_count: 1 }));
    await open();
    expect(screen.getByTestId('about.subtitle')).toHaveTextContent('Books · 1 member');
    expect(screen.getByTestId('about.subtitle')).not.toHaveTextContent('1 members');
  });

  it('the group, how it is joined and who posts, its rules and its members as plain rows', async () => {
    await open();
    expect(screen.getByTestId('screen.D13A')).toBeOnTheScreen();
    expect(screen.getByTestId('about.name')).toHaveTextContent('Lagos Readers');
    expect(screen.getByTestId('about.subtitle')).toHaveTextContent('Books · 12 members');
    expect(screen.getByTestId('about.description')).toHaveTextContent('Books, monthly.');
    expect(screen.getByTestId('about.joinRule')).toHaveTextContent('Anyone can join.');
    expect(screen.getByTestId('about.postRule')).toHaveTextContent('Premium members post.');
    expect(screen.getByTestId('about.rules')).toHaveTextContent(/1\. Be kind\./);
    expect(about.members).toHaveBeenCalledWith(GID, null);
    const owner = screen.getByTestId(`about.member.${OTHER}`);
    expect(owner.props.accessibilityLabel).toBe('Amaka, Owner');
    expect(owner.props.accessibilityRole).toBeUndefined();
    expect(screen.getByTestId(`about.member.${ME}`).props.accessibilityLabel).toBe('Me');
    expect(screen.getByTestId(`about.member.${THIRD}`).props.accessibilityLabel).toMatch(
      /, Admin$/,
    );
  });

  it('more members load on request', async () => {
    about.members.mockImplementation(async (_group, cursor) =>
      cursor
        ? page([person(THIRD, 'Tunde', 'member')])
        : page([person(OTHER, 'Amaka', 'owner')], { next_cursor: 'c2', has_more: true }),
    );
    await open();
    await fireEvent.press(screen.getByTestId('about.members.more'));
    await flush();
    expect(about.members).toHaveBeenLastCalledWith(GID, 'c2');
    expect(screen.getByTestId(`about.member.${THIRD}`)).toBeOnTheScreen();
  });

  it('mute follows the membership the API answers', async () => {
    about.mute.mockResolvedValue(membership({ muted: true }));
    await open();
    expect(screen.getByTestId('about.mute').props.value).toBe(false);
    await fireEvent(screen.getByTestId('about.mute'), 'valueChange', true);
    await flush();
    expect(about.mute).toHaveBeenCalledWith(GID, true);
    expect(screen.getByTestId('about.mute').props.value).toBe(true);
  });

  it('leaving is confirmed, then goes back to Groups', async () => {
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _body, buttons) => {
      buttons?.find((button) => button.style === 'destructive')?.onPress?.();
    });
    about.leave.mockResolvedValue();
    await open();
    await fireEvent.press(screen.getByTestId('about.leave'));
    await flush();
    expect(about.leave).toHaveBeenCalledWith(GID);
    expect(mockRouter.replace).toHaveBeenCalledWith('/groups');
  });

  it('the owner is told to hand the group on first', async () => {
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _body, buttons) => {
      buttons?.find((button) => button.style === 'destructive')?.onPress?.();
    });
    about.leave.mockRejectedValue(problem('owner_cannot_leave', 409));
    await open();
    await fireEvent.press(screen.getByTestId('about.leave'));
    await flush();
    expect(screen.getByTestId('about.actionError')).toHaveTextContent(/new owner/);
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('reports the group from group_info, naming the group', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('about.report'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/report/[userId]',
      params: {
        userId: GID,
        context: 'group_info',
        subjectType: 'group',
        subjectId: GID,
      },
    });
  });

  it('offline: mute and leave are off', async () => {
    useNetworkStore.setState({ online: false });
    await open();
    expect(screen.getByTestId('about.mute').props.disabled).toBe(true);
    expect(screen.getByTestId('about.leave')).toBeDisabled();
  });
});

describe('D13A invite people', () => {
  it('chooses people matched or chatted with and shows who was invited and who was skipped', async () => {
    about.invite.mockResolvedValue({
      created: [
        {
          id: '0190f0f0-0000-7000-8000-00000000e001',
          group_id: GID,
          group_name: 'Lagos Readers',
          inviter_id: ME,
          invitee_id: THIRD,
          status: 'pending',
          created_at: '2026-12-23T12:00:00.000Z',
          responded_at: null,
          expires_at: '2026-12-30T12:00:00.000Z',
        },
      ],
      skipped: [{ user_id: OTHER, reason: 'already_member' }],
    });
    await open();
    expect(about.candidates).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByTestId('invite.open'));
    await act(() => new Promise((r) => setTimeout(r, 350)));
    await flush();
    expect(about.candidates).toHaveBeenCalledWith('', null);
    expect(screen.getByTestId('invite.send')).toBeDisabled();
    await fireEvent.press(screen.getByTestId(`invite.person.${OTHER}`));
    await fireEvent.press(screen.getByTestId(`invite.person.${THIRD}`));
    expect(screen.getByTestId(`invite.person.${THIRD}`).props.accessibilityState.checked).toBe(
      true,
    );
    await fireEvent.press(screen.getByTestId(`invite.person.${OTHER}`));
    await fireEvent.press(screen.getByTestId(`invite.person.${OTHER}`));
    await fireEvent.press(screen.getByTestId('invite.send'));
    await flush();
    expect(about.invite).toHaveBeenCalledWith(GID, [THIRD, OTHER]);
    expect(screen.getByTestId('invite.result')).toHaveTextContent(/^Invited 1\./);
    expect(screen.getByTestId(`invite.skipped.${OTHER}`)).toHaveTextContent(
      'Amaka: already a member',
    );
  });

  it('searches after a pause; nobody to invite says who can be', async () => {
    await open();
    await fireEvent.press(screen.getByTestId('invite.open'));
    await act(() => new Promise((r) => setTimeout(r, 350)));
    await flush();
    about.candidates.mockResolvedValue(page([]));
    await fireEvent.changeText(screen.getByTestId('invite.q'), ' zz ');
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(about.candidates).not.toHaveBeenCalledWith('zz', null);
    await act(() => new Promise((r) => setTimeout(r, 350)));
    await flush();
    expect(about.candidates).toHaveBeenLastCalledWith('zz', null);
    expect(screen.getByTestId('invite.none')).toHaveTextContent(/matched or chatted with/);
  });

  it('a refused invite says why', async () => {
    about.invite.mockRejectedValue(problem('group_paused', 409));
    await open();
    await fireEvent.press(screen.getByTestId('invite.open'));
    await act(() => new Promise((r) => setTimeout(r, 350)));
    await flush();
    await fireEvent.press(screen.getByTestId(`invite.person.${THIRD}`));
    await fireEvent.press(screen.getByTestId('invite.send'));
    await flush();
    expect(screen.getByTestId('invite.sendError')).toBeOnTheScreen();
  });

  it('a paused group has no invite', async () => {
    room.detail.mockResolvedValue(detail({ status: 'paused' }));
    await open();
    expect(screen.queryByTestId('invite.open')).toBeNull();
    expect(screen.getByTestId('about.mute')).toBeOnTheScreen();
  });
});

describe('D13A for someone not in the group', () => {
  it('the group and Report only: no members, mute, invite or leave', async () => {
    room.detail.mockResolvedValue(detail({ my: null, join_rule: 'ask', post_rule: 'admins' }));
    await open();
    expect(screen.getByTestId('about.joinRule')).toHaveTextContent(/owner's approval/);
    expect(screen.getByTestId('about.postRule')).toHaveTextContent(
      'Only the owner and admins post.',
    );
    expect(about.members).not.toHaveBeenCalled();
    expect(screen.queryByTestId('about.members')).toBeNull();
    expect(screen.queryByTestId('about.mute')).toBeNull();
    expect(screen.queryByTestId('invite.open')).toBeNull();
    expect(screen.queryByTestId('about.leave')).toBeNull();
    expect(screen.getByTestId('about.report')).toBeOnTheScreen();
  });

  it('a request still waiting is not membership: no members, mute, invite or leave', async () => {
    room.detail.mockResolvedValue(detail({ my: membership({ status: 'pending_approval' }) }));
    await open();
    expect(screen.queryByTestId('about.mute')).toBeNull();
    expect(screen.queryByTestId('invite.open')).toBeNull();
    expect(screen.queryByTestId('about.leave')).toBeNull();
    expect(about.members).not.toHaveBeenCalled();
    expect(screen.getByTestId('about.report')).toBeOnTheScreen();
  });

  it('a group that is not there says so', async () => {
    room.detail.mockRejectedValue(problem('not_found', 404));
    await open();
    expect(screen.getByTestId('about.error')).toHaveTextContent("This group isn't available.");
  });

  // P-1013 (TRX-789) M6: groups off reads like not found, with no Retry.
  it('groups turned off (404 feature_disabled) reads like not there, with no retry', async () => {
    room.detail.mockRejectedValue(problem('feature_disabled', 404));
    await open();
    expect(screen.getByTestId('about.error')).toHaveTextContent("This group isn't available.");
    expect(screen.queryByTestId('about.retry')).toBeNull();
  });
});
