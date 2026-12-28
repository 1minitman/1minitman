import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { useSegments } from 'expo-router';
import { createMMKV } from 'react-native-mmkv';
import { REACTION_OUTBOX_KIND, registerReactionSender, type DiscoveryCalls } from '@/lib/discovery';
import {
  clearDropped,
  noteUnsentAtSignOut,
  recordDropped,
  useDroppedWritesStore,
} from '@/lib/dropped-writes';
import { errorFromResponse } from '@/lib/errors';
import { FEEDBACK_KIND, registerHelpSenders, type HelpCalls } from '@/lib/help';
import { createOutbox } from '@/lib/outbox';
import { useBannerStore } from '@/lib/reconnect';
import { ME_KEY } from '@/lib/settings';
import { registerStatusSender, STATUS_KIND, type StatusCalls } from '@/lib/status';
import { createKv } from '@/lib/storage/kv';
import { DroppedNotice } from './dropped-notice';

// P-1013 (TRX-789; survey X5): a queued write the server refuses for good is told, not lost.

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-router', () => ({ useSegments: jest.fn(() => ['(tabs)', 'specs']) }));

const refused = (status: number, reason: string) =>
  errorFromResponse(
    status,
    {
      type: `tag:1minitman.com,2026:problem:${reason}`,
      title: 'Title',
      status,
      instance: '/v1/thing',
      request_id: 'req_12345678',
      reason,
    },
    null,
  );

const box = () => {
  const outbox = createOutbox({
    storage: createKv(createMMKV({ id: `dropped-${Math.random()}` })),
  });
  outbox.setMember('usr_test');
  return outbox;
};

const shown = async () => {
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, 'invalidateQueries');
  await render(
    <QueryClientProvider client={client}>
      <DroppedNotice />
    </QueryClientProvider>,
  );
  return { invalidate };
};

beforeEach(() => {
  clearDropped();
  useBannerStore.setState({ banner: { status: 'hidden' } });
  jest.mocked(useSegments).mockReturnValue(['(tabs)', 'specs'] as never);
});

describe('the senders record what the server refused (X5)', () => {
  it('a reaction, feedback and a status each land in the store with the answer', async () => {
    const outbox = box();
    registerReactionSender(outbox, {
      react: () => Promise.reject(refused(402, 'quota_exhausted')),
    } as unknown as DiscoveryCalls);
    registerHelpSenders(outbox, {
      vote: () => Promise.resolve(),
      feedback: () => Promise.reject(refused(403, 'suspended')),
    } as unknown as HelpCalls);
    registerStatusSender(outbox, {
      save: () => Promise.reject(refused(403, 'entitlement')),
    } as unknown as StatusCalls);
    outbox.enqueue(REACTION_OUTBOX_KIND, { target_id: 'u1', kind: 'like', surface: 'for_you' });
    outbox.enqueue(FEEDBACK_KIND, { rating: 4, text: '' });
    outbox.enqueue(STATUS_KIND, { presence: 'invisible', note: null });
    await outbox.flush();

    expect(
      useDroppedWritesStore.getState().dropped.map((write) => [write.kind, write.error?.reason]),
    ).toEqual([
      ['reaction', 'quota_exhausted'],
      ['feedback', 'suspended'],
      ['status', 'entitlement'],
    ]);
  });
});

describe('DroppedNotice', () => {
  it('is not there when nothing was dropped', async () => {
    await shown();
    expect(screen.queryByTestId('dropped')).toBeNull();
  });

  it("says what wasn't sent and why, reads the deck and the status again, and closes", async () => {
    recordDropped('reaction')({ id: 'a' }, 'refused', refused(402, 'quota_exhausted'));
    recordDropped('status')({ id: 'b' }, 'refused', refused(403, 'entitlement'));
    const { invalidate } = await shown();

    expect(screen.getByTestId('dropped').props.role).toBe('alert');
    const message = screen.getByTestId('dropped.message');
    expect(message).toHaveTextContent(/^A reaction you made offline wasn't sent\. \S/);
    expect(message).toHaveTextContent(/Your status wasn't saved\. \S/);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['discovery', 'deck'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ME_KEY });

    await fireEvent.press(screen.getByTestId('dropped.close'));
    expect(useDroppedWritesStore.getState().dropped).toEqual([]);
    expect(screen.queryByTestId('dropped')).toBeNull();
  });

  it('says only the line when the write expired, and puts nothing back for feedback', async () => {
    recordDropped('feedback')({ id: 'c' }, 'expired', null);
    const { invalidate } = await shown();
    expect(screen.getByTestId('dropped.message')).toHaveTextContent("Your feedback wasn't sent.", {
      exact: true,
    });
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('P-1184: says how many changes a sign-out could not send, in the singular too, and closes', async () => {
    noteUnsentAtSignOut(1);
    await shown();
    expect(screen.getByTestId('dropped.message')).toHaveTextContent(
      "1 change you made offline wasn't sent before you signed out.",
      { exact: true },
    );
    noteUnsentAtSignOut(2);
    expect(await screen.findByTestId('dropped.message')).toHaveTextContent(
      /^3 changes you made offline weren't sent before you signed out\.$/,
    );
    await fireEvent.press(screen.getByTestId('dropped.close'));
    expect(useDroppedWritesStore.getState().unsentAtSignOut).toBe(0);
    expect(screen.queryByTestId('dropped')).toBeNull();
  });

  it('is not shown on the entry route', async () => {
    jest.mocked(useSegments).mockReturnValue([] as never);
    recordDropped('feedback')({ id: 'd' }, 'expired', null);
    await shown();
    expect(screen.queryByTestId('dropped')).toBeNull();
  });
});
