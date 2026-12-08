import { duration } from '@1minitman/tokens';
import { Text } from '@1minitman/ui-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { State, type PanGestureHandler } from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import { getAnimatedStyle } from 'react-native-reanimated';
import { useMenuStore } from '@/stores/menu';
import { MENU_WIDTH, MenuDrawer } from './menu-drawer';

const open = () => act(() => useMenuStore.getState().show());

/** Where the drawer is drawn right now: how visible, and how far left of its place. */
const drawn = () => {
  const style = (
    getAnimatedStyle as unknown as (element: unknown) => {
      opacity: number;
      transform: [{ translateX: number }];
    }
  )(screen.getByTestId('menu.drawer'));
  // Adding 0 turns the -0 the arithmetic leaves at rest into 0.
  return { opacity: style.opacity, x: style.transform[0].translateX + 0 };
};

beforeEach(() => {
  jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
});

afterEach(async () => {
  await act(() => useMenuStore.getState().hide());
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('MenuDrawer (D3 frame)', () => {
  it('is not on screen until it is opened', async () => {
    await render(<MenuDrawer />);
    expect(screen.queryByTestId('menu')).toBeNull();

    await open();
    expect(screen.getByTestId('menu')).toBeOnTheScreen();
    expect(screen.getByTestId('menu.drawer')).toHaveStyle({ width: MENU_WIDTH });
  });

  it('keeps a screen reader inside it and names its parts', async () => {
    await render(<MenuDrawer />);
    await open();

    expect(screen.getByTestId('menu').props.accessibilityViewIsModal).toBe(true);
    expect(screen.getByTestId('menu.drawer').props.accessibilityLabel).toBe('Menu');
    expect(screen.getByRole('button', { name: 'Close menu' })).toBeOnTheScreen();
  });

  it('reads the close control, then the card, the sections and the footer', async () => {
    await render(
      <MenuDrawer header={<Text>Card</Text>} footer={<Text>Sign out</Text>}>
        <Text>Section</Text>
      </MenuDrawer>,
    );
    await open();

    const order = screen
      .getAllByText(/^(Card|Section|Sign out|v0\.1\.0)$/)
      .map((node) => node.props.children as string);
    expect(order).toEqual(['Card', 'Section', 'Sign out', 'v0.1.0']);

    // The close control comes before the drawer, so it is the first stop.
    const json = JSON.stringify(screen.toJSON());
    expect(json.indexOf('menu.scrim')).toBeLessThan(json.indexOf('menu.drawer'));
  });

  it('shows the version of this build', async () => {
    await render(<MenuDrawer />);
    await open();
    expect(screen.getByTestId('menu.version')).toHaveTextContent('v0.1.0');
  });

  it('closes when the dark layer is pressed', async () => {
    await render(<MenuDrawer />);
    await open();

    await fireEvent.press(screen.getByTestId('menu.scrim'));
    expect(useMenuStore.getState().open).toBe(false);
    expect(screen.queryByTestId('menu')).toBeNull();
  });

  it('closes on the Android back button', async () => {
    await render(<MenuDrawer />);
    await open();

    await fireEvent(screen.getByTestId('menu.modal'), 'requestClose');
    expect(useMenuStore.getState().open).toBe(false);
  });

  it("closes on the screen reader's escape gesture", async () => {
    await render(<MenuDrawer />);
    await open();

    await fireEvent(screen.getByTestId('menu'), 'accessibilityEscape');
    expect(useMenuStore.getState().open).toBe(false);
  });

  describe('dragging', () => {
    /** A drag that ends `dx` points from where it began, moving at `speed` points a second. */
    const dragBy = async (dx: number, speed = 0) => {
      await render(<MenuDrawer />);
      await open();
      await act(() => {
        fireGestureHandler<PanGestureHandler>(getByGestureTestId('menu.drag'), [
          { state: State.BEGAN, translationX: 0 },
          { state: State.ACTIVE, translationX: dx / 2 },
          { translationX: dx },
          { state: State.END, translationX: dx, velocityX: speed },
        ]);
      });
    };

    it('closes on a long drag to the left', async () => {
      await dragBy(-120);
      expect(useMenuStore.getState().open).toBe(false);
    });

    it('closes on a short but quick flick to the left', async () => {
      await dragBy(-30, -900);
      expect(useMenuStore.getState().open).toBe(false);
    });

    it('stays open after a short, slow drag', async () => {
      await dragBy(-30, -40);
      expect(useMenuStore.getState().open).toBe(true);
    });

    it('stays open after a drag to the right', async () => {
      await dragBy(150, 900);
      expect(useMenuStore.getState().open).toBe(true);
    });
  });

  it('comes in from the left over the slow duration', async () => {
    jest.useFakeTimers();
    await render(<MenuDrawer />);
    await open();
    await act(() => jest.advanceTimersByTime(0));
    expect(drawn()).toEqual({ opacity: 0, x: -40 });

    await act(() => jest.advanceTimersByTime(duration.slow));
    expect(drawn()).toEqual({ opacity: 1, x: 0 });
  });

  it('does not move when the phone asks for less motion', async () => {
    jest.useFakeTimers();
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    await render(<MenuDrawer />);
    await act(async () => {});
    await open();
    await act(() => jest.advanceTimersByTime(0));

    expect(drawn()).toEqual({ opacity: 1, x: 0 });
  });

  it('rests out of place while closed, so it never shows in place for a frame on opening', async () => {
    jest.useFakeTimers();
    await render(<MenuDrawer />);
    await open();
    await act(() => jest.advanceTimersByTime(duration.slow));
    expect(drawn()).toEqual({ opacity: 1, x: 0 });

    await act(() => useMenuStore.getState().hide());
    await open();
    await act(() => jest.advanceTimersByTime(0));
    expect(drawn()).toEqual({ opacity: 0, x: -40 });
  });
});
