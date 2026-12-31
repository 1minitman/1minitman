import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import Report from '@/app/report/[userId]';
import { useConfigStore } from '@/lib/config';
import { CONFIG } from '@/lib/config.test-support';
import { AppError } from '@/lib/errors';
import { useNetworkStore } from '@/lib/network';
import { clearBlockedHere, handOffSheet, reportCalls } from '@/lib/safety';

// H3 (P-0748) with mocked calls and router. Synthetic ids, names and references.
const USER = '0190f0f0-0000-7000-8000-0000000000b1';
const mockRouter = { back: jest.fn(), replace: jest.fn(), push: jest.fn() };
let mockParams: Record<string, string | undefined> = {};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => mockParams,
}));
jest.mock('@/lib/haptics', () => ({ useHaptic: () => () => undefined }));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// The upload pipeline has its own tests: here "add" hands back the next evidence id at once.
let mockShotCount = 0;
let mockShotState: unknown = null;
let mockShotBusy = false;
const mockShotCancel = jest.fn();
let mockLateDone: (() => void) | null = null;
jest.mock('@/lib/use-media-upload', () => ({
  useMediaUpload: (onDone: (asset: { media_id: string }) => void) => {
    // A finished upload that arrives after the list is full (P-0783).
    mockLateDone = () => onDone({ media_id: '0190f0f0-0000-7000-8000-00000000e009' });
    return {
      state: mockShotState,
      busy: mockShotBusy,
      cancel: mockShotCancel,
      start: async () => {
        mockShotCount += 1;
        onDone({ media_id: `0190f0f0-0000-7000-8000-00000000e00${mockShotCount}` });
      },
    };
  },
}));
jest.mock('@/lib/safety', () => ({
  ...jest.requireActual('@/lib/safety'),
  reportCalls: { reasons: jest.fn(), report: jest.fn() },
}));

const calls = jest.mocked(reportCalls);
const REASONS = [
  { key: 'harass', label_key: 'report.harass', sort: 1, human_within_1h: true },
  { key: 'fake', label_key: 'report.fake', sort: 2, human_within_1h: false },
];
const refusal = (reason: string, status: number) =>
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

const show = async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await render(
    <QueryClientProvider client={client}>
      <Report />
    </QueryClientProvider>,
  );
};
const press = (id: string) => act(async () => fireEvent.press(screen.getByTestId(id)));
const disabled = (id: string) => screen.getByTestId(id).props.accessibilityState?.disabled;
const toDetails = async (reason = 'fake') => {
  await press((await screen.findByTestId(`h3.reason.${reason}`)).props.testID);
  await press('h3.next');
};

beforeEach(() => {
  jest.clearAllMocks();
  // Reset only this file's mocks: a test's mockRejectedValue must not reach the next one, and
  // jest-expo's own stubs (read by the loading skeleton) must stay.
  calls.reasons.mockReset();
  calls.report.mockReset();
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
  useNetworkStore.setState({ online: true });
  mockParams = { userId: USER, context: 'spec_profile' };
  // The screen that opened H3 hands over the name (P-1045); links are tested below.
  clearBlockedHere();
  handOffSheet(USER, { name: 'Tunde' });
  calls.reasons.mockResolvedValue(REASONS);
  mockShotCount = 0;
  mockShotState = null;
  mockShotBusy = false;
});

test('step 1: the reasons as radios; the 1-hour line is text, on its reasons only', async () => {
  await show();
  expect(await screen.findByText('Harassment or threats')).toBeOnTheScreen();
  expect(screen.getByTestId('h3.reason.harass.fast')).toHaveTextContent(/within the hour/);
  expect(screen.queryByTestId('h3.reason.fake.fast')).toBeNull();
  expect(disabled('h3.next')).toBe(true);
  await press('h3.reason.harass');
  expect(screen.getByTestId('h3.reason.harass').props.accessibilityState).toEqual({
    checked: true,
  });
  expect(disabled('h3.next')).toBeFalsy();
});

test('sends a person report with the context, trimmed details and one key; shows the reference', async () => {
  calls.report.mockResolvedValue({ public_ref: 'R-42', status: 'open' } as never);
  await show();
  await toDetails('fake');
  // Not from a conversation: no "attach messages" switch, and none sent.
  expect(screen.queryByTestId('h3.includeMessages')).toBeNull();
  await act(async () =>
    fireEvent.changeText(screen.getByTestId('h3.details'), '  Asked for money  '),
  );
  await press('h3.send');
  expect(calls.report).toHaveBeenCalledWith(
    {
      userId: USER,
      context: 'spec_profile',
      reasonKey: 'fake',
      details: 'Asked for money',
      includeMessages: false,
      alsoBlock: false,
      screenshotIds: [],
    },
    expect.stringMatching(/^[0-9a-f-]{36}$/),
  );
  expect(screen.getByTestId('h3.sent.ref')).toHaveTextContent('Your reference: R-42');
  await press('h3.done');
  expect(mockRouter.back).toHaveBeenCalled();
});

test('D13 reports a group message: its subject, from chat actions, with its messages (P-0868)', async () => {
  const MESSAGE = '0190f0f0-0000-7000-8000-00000000c003';
  mockParams = {
    userId: USER,
    context: 'chat_actions',
    name: 'Tunde',
    subjectType: 'group_message',
    subjectId: MESSAGE,
  };
  calls.report.mockResolvedValue({ public_ref: 'R-43', status: 'open' } as never);
  await show();
  await toDetails('harass');
  // From a conversation: the "attach messages" switch shows, on by default.
  expect(screen.getByTestId('h3.includeMessages')).toBeOnTheScreen();
  await press('h3.send');
  expect(calls.report).toHaveBeenCalledWith(
    {
      userId: USER,
      context: 'chat_actions',
      reasonKey: 'harass',
      details: null,
      includeMessages: true,
      alsoBlock: false,
      screenshotIds: [],
      subject: { type: 'group_message', id: MESSAGE },
    },
    expect.stringMatching(/^[0-9a-f-]{36}$/),
  );
});

test('D13A reports a group: no person named, nothing to block (P-0869)', async () => {
  const GROUP = '0190f0f0-0000-7000-8000-00000000a001';
  mockParams = {
    userId: GROUP,
    context: 'group_info',
    name: 'Lagos Readers',
    subjectType: 'group',
    subjectId: GROUP,
    alsoBlock: '1',
  };
  calls.report.mockResolvedValue({ public_ref: 'R-45', status: 'open' } as never);
  await show();
  await toDetails('harass');
  expect(screen.queryByTestId('h3.alsoBlock')).toBeNull();
  expect(screen.queryByTestId('h3.includeMessages')).toBeNull();
  await press('h3.send');
  expect(calls.report).toHaveBeenCalledWith(
    expect.objectContaining({
      userId: null,
      context: 'group_info',
      alsoBlock: false,
      includeMessages: false,
      subject: { type: 'group', id: GROUP },
    }),
    expect.any(String),
  );
  expect(screen.queryByTestId('h3.sent.blocked')).toBeNull();
});

test('an unknown subject type reports the person', async () => {
  mockParams = { userId: USER, context: 'spec_profile', subjectType: 'call', subjectId: 'x' };
  calls.report.mockResolvedValue({ public_ref: 'R-44', status: 'open' } as never);
  await show();
  await toDetails();
  await press('h3.send');
  expect(calls.report.mock.calls[0]![0]).not.toHaveProperty('subject');
});

test('a retry after a failure reuses the same Idempotency-Key', async () => {
  calls.report.mockRejectedValueOnce(refusal('internal', 500));
  calls.report.mockResolvedValueOnce({ public_ref: 'R-7', status: 'open' } as never);
  await show();
  await toDetails();
  await press('h3.send');
  expect(screen.getByTestId('h3.error')).toBeOnTheScreen();
  await press('h3.send');
  const [first, second] = calls.report.mock.calls.map(([, key]) => key);
  expect(second).toBe(first);
  expect(screen.getByTestId('h3.sent')).toBeOnTheScreen();
});

test('from H4: also-block preset, and Done leaves for Chats', async () => {
  mockParams = { userId: USER, context: 'block_sheet' };
  handOffSheet(USER, { name: 'Tunde', alsoBlock: true });
  calls.report.mockResolvedValue({ public_ref: 'R-9', status: 'open' } as never);
  await show();
  await toDetails();
  expect(screen.getByTestId('h3.alsoBlock').props.value).toBe(true);
  await press('h3.send');
  expect(calls.report.mock.calls[0]?.[0]).toMatchObject({
    alsoBlock: true,
    context: 'block_sheet',
  });
  expect(screen.getByTestId('h3.sent.blocked')).toHaveTextContent('Tunde is blocked');
  await press('h3.done');
  expect(mockRouter.replace).toHaveBeenCalledWith('/chats');
});

test('from a conversation: attach the last messages, on by default', async () => {
  mockParams = { userId: USER, context: 'chat_actions', name: 'Tunde' };
  calls.report.mockResolvedValue({ public_ref: 'R-3', status: 'open' } as never);
  await show();
  await toDetails();
  expect(screen.getByTestId('h3.includeMessages').props.value).toBe(true);
  await press('h3.send');
  expect(calls.report.mock.calls[0]?.[0]).toMatchObject({ includeMessages: true });
});

test('offline: Send is off and says why; nothing is queued', async () => {
  useNetworkStore.setState({ online: false });
  await show();
  await toDetails();
  expect(screen.getByTestId('h3.offline')).toBeOnTheScreen();
  expect(disabled('h3.send')).toBe(true);
  await press('h3.send');
  expect(calls.report).not.toHaveBeenCalled();
});

test('the daily limit has its own line; details over 1,000 cannot be sent', async () => {
  calls.report.mockRejectedValue(refusal('rate_limited', 429));
  await show();
  await toDetails();
  await press('h3.send');
  expect(screen.getByTestId('h3.error')).toHaveTextContent(/a lot of reports today/);
  await act(async () => fireEvent.changeText(screen.getByTestId('h3.details'), 'x'.repeat(1001)));
  expect(disabled('h3.send')).toBe(true);
});

test('reasons that fail to load offer a retry; an unknown context opens nothing', async () => {
  calls.reasons.mockRejectedValueOnce(refusal('internal', 500));
  await show();
  await press((await screen.findByTestId('h3.reasons.retry')).props.testID);
  await waitFor(() => expect(screen.getByTestId('h3.reason.harass')).toBeOnTheScreen());
  await screen.unmount();
  mockParams = { userId: USER, context: 'nowhere' };
  await show();
  expect(screen.getByTestId('h3.invalid')).toBeOnTheScreen();
  expect(calls.reasons).toHaveBeenCalledTimes(2);
});

describe('screenshots (P-0749)', () => {
  afterEach(() => useConfigStore.setState({ config: null }));

  test('the cap is reports.screenshots_max from GET /v1/config (P-1027)', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'reports.screenshots_max': 2 } }) });
    calls.report.mockResolvedValue({ public_ref: 'R-2', status: 'open' } as never);
    await show();
    await toDetails();
    expect(screen.getByTestId('h3.shots.add')).toHaveTextContent('Add a screenshot (0 of 2)');
    await press('h3.shots.add');
    await press('h3.shots.add');
    expect(screen.queryByTestId('h3.shots.add')).toBeNull();
    await press('h3.send');
    expect(calls.report.mock.calls[0]?.[0].screenshotIds).toHaveLength(2);
  });

  test('P-1185: a screenshot under way can be stopped', async () => {
    mockShotState = { phase: 'uploading', progress: 0.1 };
    mockShotBusy = true;
    await show();
    await toDetails();
    expect(screen.getByTestId('h3.shots.uploading')).toBeOnTheScreen();
    await press('h3.shots.cancel');
    expect(mockShotCancel).toHaveBeenCalledTimes(1);
  });

  test('a key above the contract ceiling still stops at five (P-1027)', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'reports.screenshots_max': 7 } }) });
    await show();
    await toDetails();
    expect(screen.getByTestId('h3.shots.add')).toHaveTextContent('Add a screenshot (0 of 5)');
  });

  test('at 0 no screenshot can be added (P-1027)', async () => {
    useConfigStore.setState({ config: CONFIG({ config: { 'reports.screenshots_max': 0 } }) });
    await show();
    await toDetails();
    expect(screen.queryByTestId('h3.shots.add')).toBeNull();
    expect(screen.getByTestId('h3.send')).toBeOnTheScreen();
  });

  test('up to five, each removable; their ids go with the report', async () => {
    calls.report.mockResolvedValue({ public_ref: 'R-5', status: 'open' } as never);
    await show();
    await toDetails();
    expect(screen.getByTestId('h3.shots.add')).toHaveTextContent('Add a screenshot (0 of 5)');
    for (let n = 1; n <= 5; n += 1) await press('h3.shots.add');
    expect(screen.queryByTestId('h3.shots.add')).toBeNull();
    expect(screen.getByText('Screenshot 5')).toBeOnTheScreen();
    // P-1274 (G4): each Remove says which screenshot, out of how many.
    expect(screen.getByRole('button', { name: 'Remove screenshot 2 of 5' })).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Remove screenshot 2 of 5' }));
    expect(screen.getByRole('button', { name: 'Remove screenshot 4 of 4' })).toBeOnTheScreen();
    expect(screen.getByTestId('h3.shots.add')).toHaveTextContent(/\(4 of 5\)/);
    await press('h3.send');
    expect(calls.report.mock.calls[0]?.[0].screenshotIds).toEqual([
      '0190f0f0-0000-7000-8000-00000000e001',
      '0190f0f0-0000-7000-8000-00000000e003',
      '0190f0f0-0000-7000-8000-00000000e004',
      '0190f0f0-0000-7000-8000-00000000e005',
    ]);
  });

  test("a refused screenshot says why (PM1's words)", async () => {
    mockShotState = { phase: 'refused', refusal: { reason: 'unavailable' } };
    await show();
    await toDetails();
    expect(screen.getByTestId('h3.shots.error')).toHaveTextContent(/can't be added here right now/);
  });
});

describe('guards (P-0783)', () => {
  test('two presses before a re-render send one report (the in-flight guard)', async () => {
    calls.report.mockReturnValue(new Promise(() => undefined));
    await show();
    await toDetails();
    await act(async () => {
      fireEvent.press(screen.getByTestId('h3.send'));
      fireEvent.press(screen.getByTestId('h3.send'));
    });
    expect(calls.report).toHaveBeenCalledTimes(1);
  });

  test('a sixth screenshot is never kept, even if an upload finishes late', async () => {
    calls.report.mockResolvedValue({ public_ref: 'R-6', status: 'open' } as never);
    await show();
    await toDetails();
    for (let n = 1; n <= 5; n += 1) await press('h3.shots.add');
    // The Add button is gone at five; a late upload still calls onDone.
    await act(async () => mockLateDone?.());
    await press('h3.send');
    expect(calls.report.mock.calls[0]?.[0].screenshotIds).toHaveLength(5);
  });
});

test('from a link: its name and alsoBlock are ignored; neutral wording, nothing ticked (P-1045)', async () => {
  clearBlockedHere();
  mockParams = { userId: USER, context: 'block_sheet', name: 'Someone Else', alsoBlock: '1' };
  await show();
  expect(screen.queryByText(/Someone Else/)).toBeNull();
  expect(screen.getByText('Report this person')).toBeOnTheScreen();
  await toDetails();
  expect(screen.getByTestId('h3.alsoBlock').props.value).toBe(false);
});

test('a hand-off is used once: a later link for the same member ticks nothing (reviewer, pull request 1039)', async () => {
  clearBlockedHere();
  handOffSheet(USER, { name: 'Tunde', alsoBlock: true });
  mockParams = { userId: USER, context: 'block_sheet' };
  await show();
  await toDetails();
  expect(screen.getByTestId('h3.alsoBlock').props.value).toBe(true);
  await screen.unmount();
  // The same member, from a link later in the launch.
  mockParams = { userId: USER, context: 'block_sheet', alsoBlock: '1', name: 'Tunde' };
  await show();
  expect(screen.getByText('Report this person')).toBeOnTheScreen();
  await toDetails();
  expect(screen.getByTestId('h3.alsoBlock').props.value).toBe(false);
});
