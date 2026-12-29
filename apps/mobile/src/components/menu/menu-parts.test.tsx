import { fireEvent, render, screen } from '@testing-library/react-native';
import * as Haptics from 'expo-haptics';
import { useMenuStore } from '@/stores/menu';
import { MenuRow, MenuSection } from './menu-parts';

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

describe('menu parts', () => {
  it('names a section and lists its rows under it', async () => {
    await render(
      <MenuSection label="App">
        <MenuRow label="Settings" icon="settings" onPress={jest.fn()} testID="menu.settings" />
      </MenuSection>,
    );

    expect(screen.getByRole('header', { name: 'App' })).toBeOnTheScreen();
    expect(screen.getByRole('menuitem', { name: 'Settings' })).toBeOnTheScreen();
  });

  it('reads the note after the label', async () => {
    await render(
      <MenuRow
        label="Activity"
        meta="3 new"
        icon="bell"
        onPress={jest.fn()}
        testID="menu.activity"
      />,
    );
    expect(screen.getByRole('menuitem', { name: 'Activity, 3 new' })).toBeOnTheScreen();
    expect(screen.getByText('3 new')).toBeOnTheScreen();
    // P-1190: fg-2, which keeps 4.5:1 on the pressed row's sunken fill (fg-3 there was 4.05:1).
    expect(screen.getByText('3 new').props.className).toMatch(/\btext-fg-2\b/);
    expect(screen.getByText('3 new').props.className).not.toMatch(/\btext-fg-3\b/);
  });

  it('closes the menu before it goes to its destination', async () => {
    const seen: boolean[] = [];
    useMenuStore.getState().show();
    await render(
      <MenuRow
        label="Help"
        icon="help-circle"
        onPress={() => seen.push(useMenuStore.getState().open)}
        testID="menu.help"
      />,
    );

    await fireEvent.press(screen.getByTestId('menu.help'));
    expect(seen).toEqual([false]);
    expect(useMenuStore.getState().open).toBe(false);
  });

  it('opens its destination with a selection haptic', async () => {
    const onPress = jest.fn();
    await render(<MenuRow label="Help" icon="help-circle" onPress={onPress} testID="menu.help" />);

    await fireEvent.press(screen.getByTestId('menu.help'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
  });
});
