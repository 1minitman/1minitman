// PLACEHOLDER (GAP-MOD07-40): D5's match chime until the owner's royalty-free library sound
// arrives (tokens.json `sound`, OD-25, OD-31). It blocks the production release: the real file
// replaces assets/sounds/placeholder/match-chime.wav's place in src/lib/chime.ts (one line), and
// this script, its test and the placeholder folder are then deleted.
//   node scripts/make-placeholder-chime.mjs          writes assets/sounds/placeholder/match-chime.wav
//   node scripts/make-placeholder-chime.mjs --check  fails when the file differs from what this makes
//
// Two soft sine tones a fifth apart (A5 then E6), each with a quick attack and an exponential
// fade, 0.4 s in all: 16-bit PCM, mono, 22,050 Hz (about 17 KB). The output is the same on every
// machine (no randomness, integer rounding), so the committed file can be checked against it.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RATE = 22_050;
export const SECONDS = 0.4;

/** Each tone: its frequency, when it starts and how long it rings, in seconds. */
const TONES = [
  { hz: 880, start: 0, length: 0.22 },
  { hz: 1318.51, start: 0.12, length: 0.28 },
];
const PEAK = 0.32;
const ATTACK = 0.008;

const sampleAt = (t) => {
  let sum = 0;
  for (const { hz, start, length } of TONES) {
    const local = t - start;
    if (local < 0 || local > length) continue;
    const attack = Math.min(1, local / ATTACK);
    const fade = Math.exp((-5 * local) / length);
    sum += Math.sin(2 * Math.PI * hz * local) * attack * fade;
  }
  return Math.max(-1, Math.min(1, sum * PEAK));
};

/** The chime as a WAV file. */
export const makeChime = () => {
  const frames = Math.round(RATE * SECONDS);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i += 1)
    data.writeInt16LE(Math.round(sampleAt(i / RATE) * 32_767), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
};

export const CHIME_PATH = resolve(
  fileURLToPath(import.meta.url),
  '../../assets/sounds/placeholder/match-chime.wav',
);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const made = makeChime();
  if (process.argv.includes('--check')) {
    const same = readFileSync(CHIME_PATH).equals(made);
    console.log(
      same
        ? 'the placeholder chime is what make-placeholder-chime.mjs makes'
        : 'the placeholder chime differs',
    );
    process.exit(same ? 0 : 1);
  }
  writeFileSync(CHIME_PATH, made);
  console.log(`wrote ${CHIME_PATH} (${made.length} bytes)`);
}
