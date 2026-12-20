import { MATCH_CHIME, playChime } from './chime';

jest.mock('expo-audio', () => ({ createAudioPlayer: jest.fn() }));

// D5's match chime (P-0668): plays once, lets go of the player when it ends, never throws.
const fakePlayer = () => {
  let listener: (status: { didJustFinish: boolean }) => void = () => {};
  const subscription = { remove: jest.fn() };
  const player = {
    play: jest.fn(),
    release: jest.fn(),
    addListener: jest.fn((_event: string, fn: typeof listener) => {
      listener = fn;
      return subscription;
    }),
  };
  return { player, subscription, finish: (done: boolean) => listener({ didJustFinish: done }) };
};

describe('playChime (P-0668)', () => {
  test('plays the bundled chime once and releases the player when it ends', () => {
    const { player, subscription, finish } = fakePlayer();
    const create = jest.fn(() => player);
    playChime(create);
    expect(create).toHaveBeenCalledWith(MATCH_CHIME);
    expect(player.play).toHaveBeenCalledTimes(1);
    finish(false);
    expect(player.release).not.toHaveBeenCalled();
    finish(true);
    expect(subscription.remove).toHaveBeenCalled();
    expect(player.release).toHaveBeenCalledTimes(1);
  });

  test('a player that cannot be made is skipped without an error', () => {
    expect(() =>
      playChime(() => {
        throw new Error('no audio session');
      }),
    ).not.toThrow();
  });
});
