import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { Keyboard, ScrollView, Text, TextInput, type ScrollViewInstance } from 'react-native';
import { FIELD_CLEARANCE, KeyboardScrollView, scrollTarget } from './keyboard-scroll-view';

// P-1326 (TRX-1100): on iOS a focused field low on a screen stayed under the keyboard (PM8's
// prompt answer, P2's employer). KeyboardScrollView scrolls the focused field into view once the
// keyboard is up, on every screen that uses it.

describe('scrollTarget', () => {
  const view = { offset: 100, height: 300 };

  test('a field already in view: no scroll', () => {
    expect(scrollTarget({ y: 150, height: 48 }, view)).toBeNull();
    // Its bottom plus the clearance exactly at the window's bottom still counts as in view.
    expect(scrollTarget({ y: 400 - 48 - FIELD_CLEARANCE, height: 48 }, view)).toBeNull();
  });

  test('a field below the window: its bottom and the clearance come to the window bottom', () => {
    expect(scrollTarget({ y: 600, height: 48 }, view)).toBe(600 + 48 + FIELD_CLEARANCE - 300);
    // One point past the window's bottom moves.
    expect(scrollTarget({ y: 400 - 48 - FIELD_CLEARANCE + 1, height: 48 }, view)).toBe(101);
  });

  test('a field above the window: its top comes back with the clearance, never below 0', () => {
    expect(scrollTarget({ y: 60, height: 48 }, view)).toBe(60 - FIELD_CLEARANCE);
    expect(scrollTarget({ y: 10, height: 48 }, view)).toBe(0);
  });
});

describe('KeyboardScrollView', () => {
  const on: Record<string, (() => void)[]> = {};
  let focused: { measureLayout: jest.Mock } | null;
  let scrollTo: jest.SpyInstance;
  let scrollToEnd: jest.SpyInstance;

  // A field `y` down the content, `height` tall; `inside: false` is a field in another view.
  const focus = (y: number, height = 48, inside = true) => {
    focused = {
      measureLayout: jest.fn((_to, ok: (...n: number[]) => void, fail: () => void) =>
        inside ? ok(0, y, 300, height) : fail(),
      ),
    };
  };
  const emit = (event: string) => act(() => on[event]?.forEach((handler) => handler()));
  const frame = (height: number) =>
    act(() =>
      fireEvent(screen.getByTestId('kb.scroll'), 'layout', {
        nativeEvent: { layout: { x: 0, y: 0, width: 390, height } },
      }),
    );
  const scrolled = (y: number) =>
    act(() =>
      fireEvent(screen.getByTestId('kb.scroll'), 'scroll', {
        nativeEvent: { contentOffset: { x: 0, y } },
      }),
    );

  beforeEach(() => {
    on.keyboardDidShow = [];
    on.keyboardDidHide = [];
    focused = null;
    jest.spyOn(Keyboard, 'addListener').mockImplementation((event, handler) => {
      on[event]?.push(handler as () => void);
      return { remove: jest.fn() } as unknown as ReturnType<typeof Keyboard.addListener>;
    });
    jest
      .spyOn(TextInput.State, 'currentlyFocusedInput')
      .mockImplementation(
        () => focused as unknown as ReturnType<typeof TextInput.State.currentlyFocusedInput>,
      );
    jest
      .spyOn(ScrollView.prototype, 'getInnerViewRef')
      .mockImplementation(() => ({}) as ReturnType<ScrollViewInstance['getInnerViewRef']>);
    scrollTo = jest.spyOn(ScrollView.prototype, 'scrollTo').mockImplementation(() => {});
    scrollToEnd = jest.spyOn(ScrollView.prototype, 'scrollToEnd').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const mount = async (
    props: {
      toEnd?: boolean;
      onLayout?: jest.Mock;
      onScroll?: jest.Mock;
      revealRef?: { current: unknown };
    } = {},
  ) =>
    await render(
      <KeyboardScrollView testID="kb.scroll" {...(props as object)}>
        <Text>Body</Text>
      </KeyboardScrollView>,
    );

  test('iOS: the keyboard comes up for a field below the window; the field scrolls up', async () => {
    await mount();
    await frame(400);
    focus(600);
    await emit('keyboardDidShow');
    expect(scrollTo).toHaveBeenCalledWith({ y: 600 + 48 + FIELD_CLEARANCE - 400, animated: true });
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('revealRef: the view under the field (a Save row) comes above the keyboard with it (P-1447)', async () => {
    // The field at 600 (48 tall), its Save row at 700 (44 tall): the window's bottom reaches 744.
    const below = {
      measureLayout: jest.fn((_to, ok: (...n: number[]) => void) => ok(0, 700, 300, 44)),
    };
    await mount({ revealRef: { current: below } });
    await frame(400);
    focus(600);
    await emit('keyboardDidShow');
    expect(scrollTo).toHaveBeenCalledWith({ y: 744 + FIELD_CLEARANCE - 400, animated: true });
  });

  test('revealRef not mounted: only the field comes into view', async () => {
    await mount({ revealRef: { current: null } });
    await frame(400);
    focus(600);
    await emit('keyboardDidShow');
    expect(scrollTo).toHaveBeenCalledWith({ y: 600 + 48 + FIELD_CLEARANCE - 400, animated: true });
  });

  test('Android: the frame shrinks after the keyboard event; the scroll follows the frame', async () => {
    await mount();
    await frame(700);
    focus(600);
    await emit('keyboardDidShow');
    // Still in the tall frame: nothing to do yet.
    expect(scrollTo).not.toHaveBeenCalled();
    await frame(400);
    expect(scrollTo).toHaveBeenCalledWith({ y: 272, animated: true });
  });

  test('a field already in view, the keyboard down, nothing focused, or a field elsewhere: no scroll', async () => {
    await mount();
    await frame(400);
    // Nothing focused.
    await emit('keyboardDidShow');
    // In view.
    focus(100);
    await frame(401);
    // Scrolled so the low field is already in the window.
    focus(600);
    await scrolled(300);
    await frame(400);
    // Keyboard down: the frame changes do not scroll.
    await emit('keyboardDidHide');
    focus(900);
    await frame(399);
    // A field outside this scroll view.
    focus(900, 48, false);
    await emit('keyboardDidShow');
    await frame(398);
    expect(scrollTo).not.toHaveBeenCalled();
    expect(scrollToEnd).not.toHaveBeenCalled();
  });

  test('a multi-line field growing as it is typed into keeps its last line in view', async () => {
    await mount();
    await frame(400);
    focus(300);
    await emit('keyboardDidShow');
    expect(scrollTo).not.toHaveBeenCalled();
    focus(300, 120);
    await act(() => fireEvent(screen.getByTestId('kb.scroll'), 'contentSizeChange', 390, 900));
    expect(scrollTo).toHaveBeenCalledWith({ y: 300 + 120 + FIELD_CLEARANCE - 400, animated: true });
  });

  test('toEnd scrolls to the end instead (D6: Send sits under the field)', async () => {
    await mount({ toEnd: true });
    await frame(400);
    focus(100);
    await emit('keyboardDidShow');
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: true });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  test('a button tap with the keyboard up presses it (P-1447): taps are kept by default', async () => {
    await render(
      <KeyboardScrollView testID="kbs">
        <Text>body</Text>
      </KeyboardScrollView>,
    );
    expect(screen.getByTestId('kbs')).toHaveProp('keyboardShouldPersistTaps', 'handled');
  });

  test("the screen's own onLayout and onScroll still run", async () => {
    const onLayout = jest.fn();
    const onScroll = jest.fn();
    await mount({ onLayout, onScroll });
    await frame(400);
    await scrolled(20);
    expect(onLayout).toHaveBeenCalledTimes(1);
    expect(onScroll).toHaveBeenCalledTimes(1);
  });
});

const SRC = join(__dirname, '..');
const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name) ? [path] : [];
  });

test('every scrolling body inside KeyboardSafe is a KeyboardScrollView', () => {
  const plain = sources(SRC).filter((path) => {
    const text = readFileSync(path, 'utf8');
    return [...text.matchAll(/<KeyboardSafe\b[\s\S]*?<\/KeyboardSafe>/g)].some((body) =>
      /<ScrollView\b/.test(body[0]),
    );
  });
  expect(plain.map((path) => relative(SRC, path))).toEqual([]);
  // The screens the P-1326 survey found hidden, and D6, keep it.
  for (const screen of ['app/profile/prompts.tsx', 'app/upgrade/career.tsx']) {
    expect(readFileSync(join(SRC, screen), 'utf8')).toMatch(
      /<KeyboardSafe>(?:(?!<\/KeyboardSafe>)[\s\S])*<KeyboardScrollView\b/,
    );
  }
  expect(readFileSync(join(SRC, 'app/intro/[matchId]/index.tsx'), 'utf8')).toMatch(
    /<KeyboardScrollView\s+toEnd\b/,
  );
});

/**
 * P-1447 (TRX-1222): a screen that renders a text field makes room for the keyboard, so neither
 * the field nor the button after it sits under the keyboard: `KeyboardSafe` with a
 * `KeyboardScrollView`, or `SignUpFrame`, which has both. Seven auth and settings screens had a
 * plain ScrollView and their main button under the iOS keyboard. A screen that does it another
 * way is listed here by name, with why.
 */
const KEYBOARD_EXCEPTIONS: Record<string, string> = {
  'app/chat/[id]/index.tsx':
    'D9: KeyboardSafe around an inverted thread list with the composer under it (P-1249, P-1312)',
  'app/group/[id]/index.tsx':
    'M7: KeyboardSafe around an inverted thread list with the composer under it (P-1249, P-1312)',
  'app/help/chat.tsx':
    'Support chat: KeyboardSafe around an inverted thread list with the composer under it',
  'app/(tabs)/chats.tsx':
    'D8: the search field is pinned at the top of the tab, with no button after it',
  'app/(tabs)/groups.tsx':
    'Groups tab: the search field is pinned at the top of the tab, with no button after it',
};

test('every screen with a text field makes room for the keyboard, or is a named exception', () => {
  const screens = sources(SRC).filter((path) => {
    const name = relative(SRC, path);
    return name.startsWith(`app${sep}`) || /-screen\.tsx$/.test(name);
  });
  const missing = screens
    .filter((path) => /<(TextField|TextInput|OtpInput)\b/.test(readFileSync(path, 'utf8')))
    .filter((path) => {
      const text = readFileSync(path, 'utf8');
      const safe = /<KeyboardSafe\b/.test(text) && /<KeyboardScrollView\b/.test(text);
      return !safe && !/<SignUpFrame\b/.test(text);
    })
    .map((path) => relative(SRC, path).split(sep).join('/'));
  expect(missing.sort()).toEqual(Object.keys(KEYBOARD_EXCEPTIONS).sort());
});
