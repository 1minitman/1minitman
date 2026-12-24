import { render, screen } from '@testing-library/react-native';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { Platform, Text } from 'react-native';
import { KeyboardSafe, keyboardBehavior } from './keyboard-safe';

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
