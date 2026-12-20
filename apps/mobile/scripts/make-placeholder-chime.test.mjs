import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CHIME_PATH, makeChime, RATE, SECONDS } from './make-placeholder-chime.mjs';

// The committed placeholder chime is the one the script makes (P-0668, GAP-MOD07-40): no sound of
// unknown origin.
test('the committed placeholder chime is exactly what make-placeholder-chime.mjs makes', () => {
  assert.ok(readFileSync(CHIME_PATH).equals(makeChime()));
});

test('it is a short mono 16-bit PCM WAV', () => {
  const wav = makeChime();
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), RATE);
  assert.equal(wav.readUInt32LE(40), Math.round(RATE * SECONDS) * 2);
  assert.ok(wav.length < 20_000);
});
