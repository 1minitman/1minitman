import { useQueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { Text } from 'react-native';
import { watchNetwork } from '@/lib/network';
import { watchAppFocus } from '@/lib/query-client';
import { registerReactionSender } from '@/lib/discovery';
import { watchReconnect } from '@/lib/reconnect';
import { noteFreshMe, resetFreshMe } from '@/lib/auth/restored-me';
import { onStandingRefused } from '@/lib/auth/session';
import { refreshStanding } from '@/lib/query-families';
import { AppProviders } from './app-providers';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// The gesture root binds to the animation thread, which exists only on a device.
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<{ View: unknown }>('react-native').View,
}));
jest.mock('@/lib/network', () => ({ watchNetwork: jest.fn() }));
jest.mock('@/lib/reconnect', () => ({ watchReconnect: jest.fn() }));
jest.mock('@/lib/discovery', () => ({ registerReactionSender: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({
  ...jest.requireActual<object>('@/lib/auth/session'),
  onStandingRefused: jest.fn(() => () => undefined),
}));
jest.mock('@/lib/query-families', () => ({
  ...jest.requireActual<object>('@/lib/query-families'),
  refreshStanding: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/lib/query-client', () => ({
  ...jest.requireActual('@/lib/query-client'),
  watchAppFocus: jest.fn(),
}));

const Child = () => {
  // Throws when no query client is provided.
  useQueryClient();
  return <Text>Inside</Text>;
};

describe('AppProviders', () => {
  it('gives the screens a query client and watches the network, app focus and reconnection until it closes', async () => {
    const stopNetwork = jest.fn();
    const stopFocus = jest.fn();
    jest.mocked(watchNetwork).mockReturnValue(stopNetwork);
    jest.mocked(watchAppFocus).mockReturnValue(stopFocus);
    const stopReconnect = jest.fn();
    jest.mocked(watchReconnect).mockReturnValue(stopReconnect);
    const stopReactions = jest.fn();
    jest.mocked(registerReactionSender).mockReturnValue(stopReactions);

    const view = await render(
      <AppProviders>
        <Child />
      </AppProviders>,
    );

    expect(screen.getByText('Inside')).toBeTruthy();
    expect(watchNetwork).toHaveBeenCalledTimes(1);
    expect(watchAppFocus).toHaveBeenCalledTimes(1);
    expect(watchReconnect).toHaveBeenCalledTimes(1);
    expect(registerReactionSender).toHaveBeenCalledTimes(1);

    await view.unmount();
    expect(stopNetwork).toHaveBeenCalledTimes(1);
    expect(stopFocus).toHaveBeenCalledTimes(1);
    expect(stopReconnect).toHaveBeenCalledTimes(1);
    expect(stopReactions).toHaveBeenCalledTimes(1);
  });

  it('puts the /v1/me the session just read into the cache the badges read (P-1101)', async () => {
    const Peek = () => {
      const cached = useQueryClient().getQueryData<{ id: string }>(['me']);
      return <Text>{cached?.id ?? 'none'}</Text>;
    };
    noteFreshMe({ id: 'fresh-me' } as never, Date.now());
    const view = await render(
      <AppProviders>
        <Peek />
      </AppProviders>,
    );
    await view.rerender(
      <AppProviders>
        <Peek />
      </AppProviders>,
    );
    expect(screen.getByText('fresh-me')).toBeTruthy();
    resetFreshMe();
    await view.unmount();
  });

  it('a standing refusal refetches the status and entitlements in its query client (P-1102, X4)', async () => {
    const grabbed: { client?: unknown } = {};
    const Grab = () => {
      const client = useQueryClient();
      useEffect(() => {
        grabbed.client = client;
      });
      return <Text>grab</Text>;
    };
    const view = await render(
      <AppProviders>
        <Grab />
      </AppProviders>,
    );
    const handler = jest.mocked(onStandingRefused).mock.calls.at(-1)?.[0];
    expect(handler).toBeInstanceOf(Function);
    handler!();
    expect(grabbed.client).toBeDefined();
    expect(refreshStanding).toHaveBeenCalledWith(grabbed.client);
    await view.unmount();
  });
});
