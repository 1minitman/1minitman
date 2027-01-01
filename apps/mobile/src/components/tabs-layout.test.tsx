import { act, render, screen } from '@testing-library/react-native';
import { palette } from '@1minitman/tokens';
import * as Haptics from 'expo-haptics';
import type { ReactElement, ReactNode } from 'react';
import type * as ReactNative from 'react-native';
import TabsLayout, { TABS } from '@/app/(tabs)/_layout';
import { useLocationOffCheck } from '@/lib/permissions/location-off-check';
import { useFlagsStore } from '@/stores/flags';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';

interface ScreenOptions {
  title: string;
  tabBarBadge?: string;
  tabBarAccessibilityLabel?: string;
  href?: null;
  tabBarButtonTestID: string;
  tabBarLabel: (props: { focused: boolean; color: string; children: string }) => ReactElement;
  tabBarIcon: (props: { focused: boolean }) => ReactElement;
}
interface Listeners {
  tabPress: () => void;
}

// The navigator itself is the library's; what is ours is what we hand it. The stand-in records
// that, and the device flows (Maestro) press the real bar.
const mockShell: {
  screens: Record<string, ScreenOptions>;
  listeners?: (props: { navigation: { isFocused: () => boolean } }) => Listeners;
  barStyle?: { height: number; paddingTop: number };
} = { screens: {} };

// The counts' reading is tested in lib/badges.test.ts (P-0945); here, what the bar shows.
let mockUnread: { chats: number; likes: number; activity: number; requests: number } | undefined;
jest.mock('@/lib/badges', () => ({
  ...jest.requireActual('@/lib/badges'),
  useUnread: () => mockUnread,
}));

// OB3's on-resume check has its own tests (P-1192); here, that the signed-in shell runs it.
jest.mock('@/lib/permissions/location-off-check', () => ({ useLocationOffCheck: jest.fn() }));

// The socket has its own tests (P-0810).
jest.mock('@/lib/realtime/realtime', () => ({
  RealtimeProvider: ({ children }: { children: ReactNode }) => children,
}));
jest.mock('expo-router', () => {
  const Tabs = ({
    children,
    screenListeners,
    screenOptions,
  }: {
    children: ReactNode;
    screenListeners: typeof mockShell.listeners;
    screenOptions: { tabBarStyle: typeof mockShell.barStyle };
  }) => {
    mockShell.listeners = screenListeners;
    mockShell.barStyle = screenOptions.tabBarStyle;
    return children;
  };
  Tabs.Screen = ({ name, options }: { name: string; options: ScreenOptions }) => {
    mockShell.screens[name] = options;
    return null;
  };
  const { Text } = jest.requireActual<typeof ReactNative>('react-native');
  const Redirect = ({ href }: { href: string }) => <Text testID="redirect">{href}</Text>;
  return { Tabs, Redirect, useRouter: () => ({ push: jest.fn() }) };
});

// The phone's text size, which a test sets. 1 is the size the design is drawn at.
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: jest.fn(),
}));
const textSize = (fontScale: number) =>
  jest
    .requireMock<{ default: jest.Mock }>('react-native/Libraries/Utilities/useWindowDimensions')
    .default.mockReturnValue({ width: 390, height: 844, scale: 3, fontScale });

jest.mock('expo-haptics', () => ({
  ImpactFeedbackStyle: {},
  NotificationFeedbackType: {},
  selectionAsync: jest.fn(() => Promise.resolve()),
}));

// pcm and fr are empty until their native review; this catalogue answers in the language asked.
jest.mock('@1minitman/i18n', () => ({
  ...jest.requireActual<object>('@1minitman/i18n'),
  createTranslator: (locale: string) => (key: string) => `${locale}:${key}`,
}));

beforeEach(() => {
  mockShell.screens = {};
  textSize(1);
});

afterEach(async () => {
  await act(() => {
    usePreferencesStore.getState().reset();
    useFlagsStore.getState().reset();
  });
  jest.clearAllMocks();
});

const titles = () => TABS.map((tab) => mockShell.screens[tab.name]?.title);

describe('tab badges (P-0945)', () => {
  afterEach(() => {
    mockUnread = undefined;
  });

  it('Likes shows its count, Chats its chats and Direct Specs together; Groups none', async () => {
    mockUnread = { chats: 2, likes: 5, activity: 7, requests: 1 };
    await render(<TabsLayout />);
    expect(mockShell.screens.likes?.tabBarBadge).toBe('5');
    expect(mockShell.screens.chats?.tabBarBadge).toBe('3');
    // This file's translator answers `locale:key`, so the label is the key here.
    expect(mockShell.screens.chats?.tabBarAccessibilityLabel).toBe('en:tabs.unread');
    expect(mockShell.screens.groups?.tabBarBadge).toBeUndefined();
    expect(mockShell.screens.specs?.tabBarBadge).toBeUndefined();
    expect(mockShell.screens.me?.tabBarBadge).toBeUndefined();
  });

  it('nothing at zero or before /me is read; 99+ above 99', async () => {
    await render(<TabsLayout />);
    expect(mockShell.screens.chats?.tabBarBadge).toBeUndefined();
    mockUnread = { chats: 0, likes: 0, activity: 0, requests: 0 };
    await render(<TabsLayout />);
    expect(mockShell.screens.likes?.tabBarBadge).toBeUndefined();
    expect(mockShell.screens.likes?.tabBarAccessibilityLabel).toBe('en:tabs.likes');
    mockUnread = { chats: 99, likes: 250, activity: 0, requests: 1 };
    await render(<TabsLayout />);
    expect(mockShell.screens.likes?.tabBarBadge).toBe('99+');
    expect(mockShell.screens.chats?.tabBarBadge).toBe('99+');
  });

  it('every tab without a badge is named by its label alone, never left to iOS (P-1403)', async () => {
    mockUnread = { chats: 0, likes: 0, activity: 0, requests: 0 };
    await render(<TabsLayout />);
    for (const tab of TABS) {
      expect(mockShell.screens[tab.name]?.tabBarBadge).toBeUndefined();
      expect(mockShell.screens[tab.name]?.tabBarAccessibilityLabel).toBe(`en:${tab.label}`);
    }
  });
});

describe('tab shell', () => {
  it('never shows the tabs to a suspended or banned member: H6 instead (P-0715)', async () => {
    for (const status of ['suspended', 'banned']) {
      useSessionStore.setState({ member: { id: 'm', status, onboarding_step: 10 } as never });
      await render(<TabsLayout />);
      expect(screen.getByTestId('redirect')).toHaveTextContent('/suspended');
      await screen.unmount();
    }
    useSessionStore.getState().clear();
  });

  it('runs the location-off check on resume (P-1192)', async () => {
    await render(<TabsLayout />);
    expect(useLocationOffCheck).toHaveBeenCalled();
  });

  it('has the five tabs in the product order', async () => {
    await render(<TabsLayout />);
    expect(TABS.map((tab) => tab.name)).toEqual(['specs', 'likes', 'chats', 'groups', 'me']);
    expect(titles()).toEqual([
      'en:tabs.specs',
      'en:tabs.likes',
      'en:tabs.chats',
      'en:tabs.groups',
      'en:tabs.profile',
    ]);
    expect(TABS.map((tab) => mockShell.screens[tab.name]?.tabBarButtonTestID)).toEqual([
      'tabs.specs',
      'tabs.likes',
      'tabs.chats',
      'tabs.groups',
      'tabs.profile',
    ]);
  });

  it('changes the labels when the language changes', async () => {
    await render(<TabsLayout />);
    await act(() => usePreferencesStore.getState().setLocale('fr'));
    expect(titles()).toEqual([
      'fr:tabs.specs',
      'fr:tabs.likes',
      'fr:tabs.chats',
      'fr:tabs.groups',
      'fr:tabs.profile',
    ]);
  });

  it('gives the selection haptic when the tab changes, not when the current tab is pressed', async () => {
    await render(<TabsLayout />);

    mockShell.listeners?.({ navigation: { isFocused: () => true } }).tabPress();
    expect(Haptics.selectionAsync).not.toHaveBeenCalled();

    mockShell.listeners?.({ navigation: { isFocused: () => false } }).tabPress();
    expect(Haptics.selectionAsync).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the member has turned haptics off', async () => {
    await act(() => usePreferencesStore.getState().setHapticsEnabled(false));
    await render(<TabsLayout />);

    mockShell.listeners?.({ navigation: { isFocused: () => false } }).tabPress();
    expect(Haptics.selectionAsync).not.toHaveBeenCalled();
  });

  it('shows Groups by default and takes it away when its flag is off', async () => {
    await render(<TabsLayout />);
    expect(TABS.every((tab) => !('href' in (mockShell.screens[tab.name] ?? {})))).toBe(true);

    await act(() => useFlagsStore.getState().setFlags({ 'groups.enabled': false }));
    expect(mockShell.screens.groups?.href).toBeNull();
    expect(
      TABS.filter((tab) => tab.name !== 'groups').every(
        (tab) => !('href' in (mockShell.screens[tab.name] ?? {})),
      ),
    ).toBe(true);
  });

  it('draws the selected label heavier, in the colour it is given', async () => {
    await render(<TabsLayout />);
    const label = mockShell.screens.likes?.tabBarLabel;
    if (!label) throw new Error('no label');

    const { rerender } = await render(
      label({ focused: true, color: palette.ink, children: 'Likes' }),
    );
    expect(screen.getByText('Likes')).toHaveStyle({
      fontFamily: 'Manrope_800ExtraBold',
      color: palette.ink,
      fontSize: 12,
      lineHeight: 14,
    });

    await rerender(label({ focused: false, color: palette.n500, children: 'Likes' }));
    expect(screen.getByText('Likes')).toHaveStyle({
      fontFamily: 'Manrope_600SemiBold',
      color: palette.n500,
    });
  });

  it('draws an icon for every tab, selected or not', async () => {
    await render(<TabsLayout />);
    for (const tab of TABS) {
      const icon = mockShell.screens[tab.name]?.tabBarIcon;
      if (!icon) throw new Error(`no icon for ${tab.name}`);
      const view = await render(icon({ focused: true }));
      expect(view.toJSON()).not.toBeNull();
      await view.rerender(icon({ focused: false }));
      expect(view.toJSON()).not.toBeNull();
    }
  });

  it('makes the bar as high as the token says (the test phone keeps no space at the bottom)', async () => {
    await render(<TabsLayout />);
    expect(mockShell.barStyle).toMatchObject({ height: 56, paddingTop: 6 });
  });

  it('grows the bar with the label when the phone asks for larger text, up to twice', async () => {
    const at = textSize;

    at(1.5);
    const view = await render(<TabsLayout />);
    expect(mockShell.barStyle).toMatchObject({ height: 56 + 7 });

    at(3);
    await view.rerender(<TabsLayout />);
    expect(mockShell.barStyle).toMatchObject({ height: 56 + 14 });

    at(0.85);
    await view.rerender(<TabsLayout />);
    expect(mockShell.barStyle).toMatchObject({ height: 56 });
  });

  it('draws a label smaller to fit its tab, never below the size the design draws it at', async () => {
    const labelAt = async (fontScale: number) => {
      textSize(fontScale);
      const view = await render(<TabsLayout />);
      const label = mockShell.screens.likes?.tabBarLabel;
      if (!label) throw new Error('no label');
      await view.unmount();
      const shown = await render(label({ focused: false, color: palette.n500, children: 'Likes' }));
      const props = shown.getByText('Likes').props;
      await shown.unmount();
      return props;
    };

    // Grows to twice, on one line, and shrinks only to fit.
    expect(await labelAt(2)).toMatchObject({
      maxFontSizeMultiplier: 2,
      adjustsFontSizeToFit: true,
      numberOfLines: 1,
      minimumFontScale: 0.5,
    });
    // The floor times the phone's scale is always the design size: 1.5 × ⅔, 2 × ½ (held at 2).
    expect((await labelAt(1.5)).minimumFontScale).toBeCloseTo(1 / 1.5);
    expect((await labelAt(3)).minimumFontScale).toBe(0.5);
    // At the ordinary size, and below it, a label does not shrink at all.
    expect((await labelAt(1)).minimumFontScale).toBe(1);
    expect((await labelAt(0.85)).minimumFontScale).toBe(1);
  });

  it('carries the menu drawer, closed', async () => {
    await render(<TabsLayout />);
    expect(screen.queryByTestId('menu')).toBeNull();
  });
});
