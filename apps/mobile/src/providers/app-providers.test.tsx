import { useQueryClient } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';
import { watchNetwork } from '@/lib/network';
import { watchAppFocus } from '@/lib/query-client';
import { AppProviders } from './app-providers';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// The gesture root binds to the animation thread, which exists only on a device.
jest.mock('react-native-gesture-handler', () => ({
  GestureHandlerRootView: jest.requireActual<{ View: unknown }>('react-native').View,
}));
jest.mock('@/lib/network', () => ({ watchNetwork: jest.fn() }));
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
  it('gives the screens a query client and watches the network and app focus until it closes', async () => {
    const stopNetwork = jest.fn();
    const stopFocus = jest.fn();
    jest.mocked(watchNetwork).mockReturnValue(stopNetwork);
    jest.mocked(watchAppFocus).mockReturnValue(stopFocus);

    const view = await render(
      <AppProviders>
        <Child />
      </AppProviders>,
    );

    expect(screen.getByText('Inside')).toBeTruthy();
    expect(watchNetwork).toHaveBeenCalledTimes(1);
    expect(watchAppFocus).toHaveBeenCalledTimes(1);

    await view.unmount();
    expect(stopNetwork).toHaveBeenCalledTimes(1);
    expect(stopFocus).toHaveBeenCalledTimes(1);
  });
});
