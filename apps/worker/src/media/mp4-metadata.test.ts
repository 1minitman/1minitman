import { describe, expect, test } from 'bun:test';
import { createFile, MP4BoxBuffer } from 'mp4box';
import { MAX_INPUT_BYTES, MAX_MOOV_BYTES, stripMp4Metadata } from './mp4-metadata';
import {
  cc,
  text,
  cat,
  be32,
  box,
  full,
  mvhd,
  type TrackSpec,
  type FileSpec,
  build,
  IPHONE_GPS,
  ANDROID_GPS,
  TRACK_GPS,
  DEVICE,
  video,
  mebx,
  iphone,
  android,
  m4a,
  zeros,
  audio,
} from './mp4-test-fixtures';

// P-1481 (TRX-1256, GAP-MOD04-47): the container metadata strip against synthetic files built here
// box by box in the layouts phones write (no real clip: this repository is public and a real clip
// carries where and on what it was recorded). Each output is read twice: by this file's own walk
// and by mp4box.js (BSD-3-Clause, a test-only dependency), an independent parser, which must find
// the kept tracks and, at the offsets it computes, the same sample bytes as before.

// ---- reading the output --------------------------------------------------------------------------

interface Walked {
  type: string;
  path: string;
  start: number;
  size: number;
}
const CONTAINERS = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'dinf',
  'tref',
  'edts',
  'udta',
  'meta',
]);
/** Every box, with its path, as a plain reader sees them; throws on any size that does not fit. */
const walk = (bytes: Uint8Array, from = 0, to = bytes.length, prefix = ''): Walked[] => {
  const out: Walked[] = [];
  let at = from;
  while (at < to) {
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    let size = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    let header = 8;
    if (size === 1) {
      size = view.getUint32(at + 8) * 2 ** 32 + view.getUint32(at + 12);
      header = 16;
    }
    if (size < header || at + size > to) throw new Error(`${prefix}${type} does not fit`);
    const path = `${prefix}${type}`;
    out.push({ type, path, start: at, size });
    if (CONTAINERS.has(type)) {
      const bodyStart = at + header + (type === 'meta' ? 4 : 0);
      out.push(...walk(bytes, bodyStart, at + size, `${path}/`));
    }
    at += size;
  }
  expect(at).toBe(to);
  return out;
};
const latin1 = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');

/** mp4box.js's view of the file: the tracks and, per track, each sample's bytes at its offset. */
const independent = (bytes: Uint8Array) => {
  const errors: string[] = [];
  const file = createFile();
  file.onError = (module, message) => errors.push(`${module}: ${message}`);
  let ids: number[] = [];
  file.onReady = (info) => {
    ids = info.tracks.map((track) => track.id);
  };
  const buffer = MP4BoxBuffer.fromArrayBuffer(bytes.slice().buffer, 0);
  file.appendBuffer(buffer);
  file.flush();
  const samples = Object.fromEntries(
    ids.map((id) => [
      id,
      file
        .getTrackSamplesInfo(id)
        .map((sample) => latin1(bytes.subarray(sample.offset, sample.offset + sample.size))),
    ]),
  );
  return { errors, ids, samples };
};

const samplesOf = (track: TrackSpec) => track.samples.map(latin1);

// ---- the cases -----------------------------------------------------------------------------------

describe('stripMp4Metadata (P-1481)', () => {
  test('iPhone QuickTime, moov before mdat: udta, meta, XMP and the metadata track go; offsets move back; every sample stays', () => {
    const spec = iphone();
    const input = build(spec);
    // The fixture holds what a phone writes.
    for (const needle of [IPHONE_GPS, TRACK_GPS, DEVICE]) expect(latin1(input)).toContain(needle);
    expect(independent(input).ids).toEqual([1, 2, 3]);

    const output = stripMp4Metadata(input);
    expect(output).not.toBeNull();
    const boxes = walk(output!);
    expect(boxes.filter((b) => !b.path.includes('/')).map((b) => b.type)).toEqual([
      'ftyp',
      'wide',
      'moov',
      'mdat',
    ]);
    expect(boxes.filter((b) => ['udta', 'meta', 'uuid'].includes(b.type))).toEqual([]);
    for (const needle of [
      IPHONE_GPS,
      TRACK_GPS,
      DEVICE,
      'com.apple.quicktime.location',
      'xmpmeta',
    ]) {
      expect(latin1(output!)).not.toContain(needle);
    }
    // mdat keeps its length: the metadata track's samples are zeros in place.
    const mdatOf = (bytes: Uint8Array) => walk(bytes).find((b) => b.type === 'mdat')!.size;
    expect(mdatOf(output!)).toBe(mdatOf(input));
    // The video track's reference to the dropped track goes; the one to the audio track stays.
    expect(boxes.filter((b) => b.path.startsWith('moov/trak/tref/')).map((b) => b.type)).toEqual([
      'chap',
    ]);
    // mvhd's next_track_ID (4) is still above every track left.
    const mvhdBox = boxes.find((b) => b.path === 'moov/mvhd')!;
    expect(new DataView(output!.buffer).getUint32(mvhdBox.start + mvhdBox.size - 4)).toBe(4);

    const read = independent(output!);
    expect(read.errors).toEqual([]);
    expect(read.ids).toEqual([1, 2]);
    expect(read.samples).toEqual({ 1: samplesOf(spec.tracks[0]!), 2: samplesOf(spec.tracks[1]!) });
  });

  test('Android MP4, mdat before moov: udta (©xyz, loci) and meta go; offsets are untouched', () => {
    const spec = android();
    const input = build(spec);
    expect(latin1(input)).toContain(ANDROID_GPS);
    const output = stripMp4Metadata(input)!;
    expect(output).not.toBeNull();
    expect(walk(output).filter((b) => ['udta', 'meta', 'loci'].includes(b.type))).toEqual([]);
    for (const needle of [ANDROID_GPS, 'Westminster', 'Android 15'])
      expect(latin1(output)).not.toContain(needle);
    const read = independent(output);
    expect(read.errors).toEqual([]);
    expect(read.samples).toEqual({ 1: samplesOf(spec.tracks[0]!), 2: samplesOf(spec.tracks[1]!) });
  });

  test('M4A voice recording: the iTunes-style tags in udta/meta go', () => {
    const spec = m4a();
    const output = stripMp4Metadata(build(spec))!;
    expect(output).not.toBeNull();
    expect(latin1(output)).not.toContain(IPHONE_GPS);
    expect(walk(output).filter((b) => ['udta', 'meta'].includes(b.type))).toEqual([]);
    expect(independent(output).samples).toEqual({ 1: samplesOf(spec.tracks[0]!) });
  });

  test('a file with no metadata comes out byte for byte the same; a 64-bit mdat is read', () => {
    const clean = build({
      parts: [box('ftyp', cc('isom'), be32(0), cc('isom')), 'MOOV', 'MDAT'],
      tracks: [video(1)],
    });
    expect(stripMp4Metadata(clean)).toEqual(clean);
    const spec: FileSpec = {
      ...iphone(),
      parts: [box('ftyp', cc('qt  '), be32(0), cc('qt  ')), 'MOOV', 'MDAT64'],
    };
    const output = stripMp4Metadata(build(spec))!;
    expect(output).not.toBeNull();
    expect(independent(output).samples).toEqual({
      1: samplesOf(spec.tracks[0]!),
      2: samplesOf(spec.tracks[1]!),
    });
  });

  test('fail closed: what cannot be read whole is null, never passed through', () => {
    const good = build(iphone());
    const moov = walk(good).find((b) => b.type === 'moov')!;
    const patched = (at: number, value: number) => {
      const copy = good.slice();
      new DataView(copy.buffer).setUint32(at, value);
      return copy;
    };
    const stco = walk(good).filter((b) => b.type === 'stco')[0]!;
    const cases: Record<string, Uint8Array> = {
      'truncated in moov': good.subarray(0, moov.start + 40),
      'truncated in mdat': good.subarray(0, good.length - 3),
      'moov overflows the file': patched(moov.start, good.length - moov.start + 100),
      // moov grown over the (small) mdat after it: the samples would sit inside moov.
      'a chunk offset inside moov': patched(moov.start, good.length - moov.start),
      'a box smaller than its header': patched(moov.start + 8, 4),
      'a size-0 box inside moov': patched(moov.start + 8, 0),
      'a chunk offset past the file': patched(stco.start + 16, good.length + 10),
      'a chunk offset into removed bytes': patched(
        stco.start + 16,
        walk(good).find((b) => b.type === 'uuid')!.start + 8,
      ),
      'two moovs': cat(good, box('moov', mvhd(2))),
      'no moov': box('ftyp', cc('isom'), be32(0), cc('isom')),
      'only a metadata track': build({ parts: ['MOOV', 'MDAT'], tracks: [mebx(1)] }),
      'fragmented, with metadata before the fragments': cat(
        good,
        box('moof', full('mfhd', 0, 0, be32(1))),
        box('mdat', text('FRAG')),
      ),
      'not a container at all': Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]),
      empty: new Uint8Array(0),
    };
    for (const [name, bytes] of Object.entries(cases)) {
      expect({ name, result: stripMp4Metadata(bytes) }).toEqual({ name, result: null });
    }
  });

  describe('bounded work: a number written in the file never sets how long it runs', () => {
    /** The result, and how long it took, in milliseconds. */
    const timed = (bytes: Uint8Array) => {
      const started = performance.now();
      const result = stripMp4Metadata(bytes);
      return { result, ms: performance.now() - started };
    };
    const good = build(iphone());
    const boxes = walk(good);
    const moov = boxes.find((b) => b.type === 'moov')!;
    const trakOf = (kind: string) =>
      boxes.find(
        (b) => b.type === 'trak' && latin1(good.subarray(b.start, b.start + b.size)).includes(kind),
      )!;
    const inTrak = (trak: Walked, type: string) =>
      boxes.find(
        (b) => b.type === type && b.start > trak.start && b.start < trak.start + trak.size,
      )!;
    const metadata = trakOf('mebx');
    const kept = trakOf('avc1');
    const patch = (...writes: [number, number][]) => {
      const copy = good.slice();
      const view = new DataView(copy.buffer);
      for (const [at, value] of writes) view.setUint32(at, value);
      return copy;
    };
    // Full boxes: size, type, version and flags, then the fields.
    const stsc = inTrak(metadata, 'stsc');
    const stsz = inTrak(metadata, 'stsz');
    const stco = inTrak(metadata, 'stco');

    test('crafted sample-table counts are refused at once', () => {
      const cases: Record<string, Uint8Array> = {
        // 2^32 - 1 one-byte samples in one chunk: a per-sample loop would run for minutes.
        'huge counts with one size for every sample': patch(
          [stsc.start + 20, 0xffffffff],
          [stsz.start + 12, 1],
          [stsz.start + 16, 0xffffffff],
        ),
        'fixed-size samples larger than the file': patch([stsz.start + 12, good.length]),
        'a sample count past its stsz': patch([stsz.start + 16, 0xffffffff]),
        'a chunk count past its stco': patch([stco.start + 12, 0xffffffff]),
        'a run count past its stsc': patch([stsc.start + 12, 0xffffffff]),
        'a kept track chunk count past its stco': patch([
          inTrak(kept, 'stco').start + 12,
          0xffffffff,
        ]),
        // A dropped track's samples are zeroed: never inside moov, whose bytes are rebuilt.
        'a dropped track chunk inside moov': patch([stco.start + 16, moov.start + 8]),
      };
      for (const [name, bytes] of Object.entries(cases)) {
        const { result, ms } = timed(bytes);
        expect({ name, result, fast: ms < 100 }).toEqual({ name, result: null, fast: true });
      }
    });

    test('a deep or wide box tree: fixed depth, bounded breadth, no stack or memory blow-up', () => {
      /** `depth` boxes of `type`, each inside the one before, written straight into one array. */
      const nested = (type: string, depth: number) => {
        const out = new Uint8Array(depth * 8);
        const view = new DataView(out.buffer);
        for (let i = 0; i < depth; i += 1) {
          view.setUint32(i * 8, (depth - i) * 8);
          out.set(cc(type), i * 8 + 4);
        }
        return out;
      };
      const deepInKeptTrack = build({
        ...iphone(),
        tracks: [video(1, { extra: [nested('mdia', 100_000)] }), audio(2), mebx(3)],
      });
      const deep = timed(deepInKeptTrack);
      // Read and written once (the nesting is copied, not walked): the metadata still goes.
      expect({ stripped: deep.result !== null, fast: deep.ms < 500 }).toEqual({
        stripped: true,
        fast: true,
      });
      expect(latin1(deep.result!).includes(IPHONE_GPS)).toBe(false);

      const cases: Record<string, Uint8Array> = {
        'nested tracks with no track header': build({
          ...iphone(),
          moovExtra: [nested('trak', 100_000)],
        }),
        'more boxes in moov than any file needs': build({
          ...iphone(),
          moovExtra: Array.from({ length: 5000 }, () => box('free')),
        }),
        'more boxes at the top level than any file needs': cat(
          good,
          ...Array.from({ length: 70_000 }, () => box('free')),
        ),
      };
      for (const [name, bytes] of Object.entries(cases)) {
        const { result, ms } = timed(bytes);
        expect({ name, result, fast: ms < 500 }).toEqual({ name, result: null, fast: true });
      }
    });

    test('an oversize moov, or a file larger than any stored upload, is refused unread', () => {
      const oversize = build({ ...iphone(), moovExtra: [box('free', zeros(MAX_MOOV_BYTES))] });
      const big = timed(oversize);
      expect({ result: big.result, fast: big.ms < 100 }).toEqual({ result: null, fast: true });
      // Just under the ceiling is read, in one pass, into one output array.
      const large = timed(
        build({ ...iphone(), moovExtra: [box('free', zeros(MAX_MOOV_BYTES - 64 * 1024))] }),
      );
      expect({ stripped: large.result !== null, fast: large.ms < 1000 }).toEqual({
        stripped: true,
        fast: true,
      });
      expect(stripMp4Metadata(new Uint8Array(MAX_INPUT_BYTES + 1))).toBeNull();
    });
  });
});
