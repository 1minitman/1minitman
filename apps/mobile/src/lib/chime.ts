import { createAudioPlayer, type AudioSource } from 'expo-audio';

/**
 * D5's match chime (P-0668, GAP-MOD07-38). The caller plays it only when the member has sounds on (`sounds_enabled`). It
 * plays once, in the foreground; the audio mode is left as it is, so on iOS the silent switch
 * silences it. Reduce motion does not (it is about motion, not sound). A sound that cannot play
 * is skipped without a word: the match screen does not depend on it.
 */
// PLACEHOLDER (GAP-MOD07-40, blocks the production release): a generated stand-in
// (`scripts/make-placeholder-chime.mjs`) until the owner's library sound (tokens.json `sound`,
// OD-25). The swap is this one line.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a bundled asset
export const MATCH_CHIME: AudioSource = require('../../assets/sounds/placeholder/match-chime.wav');

type Create = (source: AudioSource) => {
  play: () => void;
  release: () => void;
  addListener: (
    event: 'playbackStatusUpdate',
    listener: (status: { didJustFinish: boolean }) => void,
  ) => { remove: () => void };
};

export const playChime = (create: Create = createAudioPlayer as unknown as Create) => {
  try {
    const player = create(MATCH_CHIME);
    const done = player.addListener('playbackStatusUpdate', (status) => {
      if (!status.didJustFinish) return;
      done.remove();
      player.release();
    });
    player.play();
  } catch {
    // No sound, same screen.
  }
};
