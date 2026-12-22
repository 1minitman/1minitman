import { useReduceMotion } from '@1minitman/ui-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { EffectPlayer, EffectTag, EffectTray } from '@/components/chat/effects';
import type { MessageEffect } from '@/lib/effects';

// MOD-08 (P-0836): the effects tray, tag and player.
jest.mock('@1minitman/ui-native', () => ({
  ...jest.requireActual('@1minitman/ui-native'),
  useReduceMotion: jest.fn(() => false),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));

const still = jest.mocked(useReduceMotion);
const effect = (key: string): MessageEffect => ({
  key,
  label_key: `fx.${key}`,
  animation_ref: `lottie/${key}`,
  plays_once: true,
  min_role: 'CLASSIC',
});

beforeEach(() => {
  jest.clearAllMocks();
  still.mockReturnValue(false);
});

describe('the tray', () => {
  it('one effect at a time, by its label; again or "No effect" clears it', async () => {
    const onSelect = jest.fn();
    await render(
      <EffectTray
        effects={[effect('confetti'), effect('hearts')]}
        selected="hearts"
        onSelect={onSelect}
      />,
    );
    expect(screen.getByTestId('chat.effect.pick.confetti')).toHaveTextContent('Confetti');
    expect(screen.getByTestId('chat.effect.pick.hearts').props.accessibilityState.checked).toBe(
      true,
    );
    await fireEvent.press(screen.getByTestId('chat.effect.pick.confetti'));
    expect(onSelect).toHaveBeenLastCalledWith('confetti');
    await fireEvent.press(screen.getByTestId('chat.effect.pick.hearts'));
    expect(onSelect).toHaveBeenLastCalledWith(null);
    await fireEvent.press(screen.getByTestId('chat.effect.none'));
    expect(onSelect).toHaveBeenLastCalledWith(null);
  });

  it('the tag names the effect', async () => {
    await render(<EffectTag name="Wink" testID="tag" />);
    expect(screen.getByTestId('tag')).toHaveTextContent('✨ Wink');
  });
});

describe('the player', () => {
  it('draws a known effect once, hidden from screen readers, then is done', async () => {
    const onDone = jest.fn();
    await render(<EffectPlayer animationRef="lottie/confetti" onDone={onDone} />);
    const layer = screen.getByTestId('chat.effect.playing.confetti', {
      includeHiddenElements: true,
    });
    expect(layer.props.accessibilityElementsHidden).toBe(true);
    expect(onDone).not.toHaveBeenCalled();
    await act(() => new Promise((r) => setTimeout(r, 1600)));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it.each(['lottie/hearts', 'lottie/wink', 'lottie/spotlight'])('draws %s', async (ref) => {
    await render(<EffectPlayer animationRef={ref} onDone={jest.fn()} />);
    expect(
      screen.getByTestId(`chat.effect.playing.${ref.slice('lottie/'.length)}`, {
        includeHiddenElements: true,
      }),
    ).toBeOnTheScreen();
  });

  it('with reduced motion, or a ref the app does not draw, nothing plays and it is done at once', async () => {
    const onDone = jest.fn();
    still.mockReturnValue(true);
    await render(<EffectPlayer animationRef="lottie/confetti" onDone={onDone} />);
    expect(
      screen.queryByTestId('chat.effect.playing.confetti', { includeHiddenElements: true }),
    ).toBeNull();
    expect(onDone).toHaveBeenCalledTimes(1);
    await screen.unmount();
    still.mockReturnValue(false);
    const later = jest.fn();
    await render(<EffectPlayer animationRef="lottie/fireworks" onDone={later} />);
    expect(screen.toJSON()).toBeNull();
    expect(later).toHaveBeenCalledTimes(1);
  });
});
