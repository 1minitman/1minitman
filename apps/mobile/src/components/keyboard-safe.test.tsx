import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Platform, Text } from 'react-native';
import { KeyboardSafe, ScreenStack, keyboardBehavior, useScreensTop } from './keyboard-safe';

// P-0964: on Android the keyboard covered every composer and its Send button. Each platform now
// has a behavior, and the app's screens take it from KeyboardSafe only.

// The real view takes `behavior` itself and passes only its View props on; this stand-in shows
// what it was given.
jest.mock('react-native/Libraries/Components/Keyboard/KeyboardAvoidingView', () => {
  const { View } = jest.requireActual('react-native');
  const Stand = ({
    behavior,
    keyboardVerticalOffset,
    children,
    testID,
  }: {
    behavior?: string;
    keyboardVerticalOffset?: number;
    children?: unknown;
    testID?: string;
  }) => (
    <View testID={testID} accessibilityHint={`${behavior ?? 'none'}:${keyboardVerticalOffset}`}>
      {children}
    </View>
  );
  return { __esModule: true, default: Stand };
});

const os = Platform.OS;
afterEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
  useScreensTop.setState({ top: 0 });
});
const onPlatform = (value: 'ios' | 'android') =>
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => value });

test('both platforms pad by the keyboard', () => {
  expect(keyboardBehavior('ios')).toBe('padding');
  expect(keyboardBehavior('android')).toBe('padding');
  expect(keyboardBehavior('web')).toBeUndefined();
});

test.each(['ios', 'android'] as const)(
  'on %s the view is given that behavior',
  async (platform) => {
    onPlatform(platform);
    await render(
      <KeyboardSafe testID="kb" offset={12}>
        <Text>body</Text>
      </KeyboardSafe>,
    );
    expect(screen.getByTestId('kb')).toHaveProp('accessibilityHint', 'padding:12');
    expect(screen.getByText('body')).toBeTruthy();
  },
);

// P-1312 (TRX-1086): the offline banner pushed the screens down, and the keyboard's overlap was
// reckoned without it, so D9's Send was under the keyboard while offline (Android, P-1229).
test.each(['ios', 'android'] as const)(
  'P-1312: on %s, what sits above the screens is added to the offset',
  async (platform) => {
    onPlatform(platform);
    useScreensTop.setState({ top: 150 });
    await render(
      <KeyboardSafe testID="kb" offset={12}>
        <Text>body</Text>
      </KeyboardSafe>,
    );
    expect(screen.getByTestId('kb')).toHaveProp('accessibilityHint', 'padding:162');
  },
);

test('P-1312: the screens box records where it starts; a composer follows it up and down', async () => {
  await render(
    <ScreenStack>
      <KeyboardSafe testID="kb">
        <Text>composer</Text>
      </KeyboardSafe>
    </ScreenStack>,
  );
  const layout = (y: number) => ({
    nativeEvent: { layout: { x: 0, y, width: 390, height: 844 - y } },
  });
  expect(screen.getByTestId('kb')).toHaveProp('accessibilityHint', 'padding:0');
  // The banner (and the dropped notice under it) come up: the screens start 150 down.
  await act(async () => fireEvent(screen.getByTestId('screen-stack'), 'layout', layout(150)));
  expect(useScreensTop.getState().top).toBe(150);
  expect(screen.getByTestId('kb')).toHaveProp('accessibilityHint', 'padding:150');
  // Back online, the banner goes: the offset goes with it.
  await act(async () => fireEvent(screen.getByTestId('screen-stack'), 'layout', layout(0)));
  expect(screen.getByTestId('kb')).toHaveProp('accessibilityHint', 'padding:0');
});

const SRC = join(__dirname, '..');
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });

test('no screen uses KeyboardAvoidingView itself (it left Android without a behavior)', () => {
  const direct = sources(SRC)
    .filter((path) => !path.endsWith('keyboard-safe.tsx'))
    .filter((path) => /\bKeyboardAvoidingView\b/.test(readFileSync(path, 'utf8')))
    .map((path) => relative(SRC, path));
  expect(direct).toEqual([]);
});

test('P-1312: the root layout puts the screens in ScreenStack, below the banner and notice', () => {
  const layout = readFileSync(join(SRC, 'app/_layout.tsx'), 'utf8');
  const stack = layout.indexOf('<ScreenStack>');
  expect(stack).toBeGreaterThan(layout.indexOf('<NetworkBanner />'));
  expect(stack).toBeGreaterThan(layout.indexOf('<DroppedNotice />'));
  expect(layout.indexOf('<Screens />')).toBeGreaterThan(stack);
  expect(layout.indexOf('</ScreenStack>')).toBeGreaterThan(layout.indexOf('<Screens />'));
});

test('the screens with a composer or a long text field use KeyboardSafe', () => {
  const screens = [
    'app/chat/[id]/index.tsx',
    'app/group/[id]/index.tsx',
    'app/help/chat.tsx',
    'app/help/index.tsx',
    'app/report/[userId].tsx',
    'app/direct-spec/[userId].tsx',
    'app/intro/[matchId]/index.tsx',
    'app/profile/about.tsx',
    'app/profile/prompts.tsx',
    'app/(blocked)/suspended.tsx',
    'app/account/restricted.tsx',
    'components/sign-up/parts.tsx',
  ];
  expect(
    screens.filter((path) => !readFileSync(join(SRC, path), 'utf8').includes('<KeyboardSafe')),
  ).toEqual([]);
});
