import { describe, expect, test } from 'bun:test';
import { createFile, MP4BoxBuffer } from 'mp4box';
import {
  MAX_INPUT_BYTES,
  MAX_MOOV_BYTES,
  stripByMime,
  stripHeifMetadata,
  stripMp4Metadata,
} from './mp4-metadata';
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
  heic,
  HEIC_IMAGE,
  heicExif,
  heicXmp,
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
    } else if (size === 0 && prefix === '') {
      // To the end of the file: the top level only.
      size = to - at;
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

describe('stripHeifMetadata (P-1482, GAP-MOD04-58)', () => {
  /** Every item mp4box finds, and the primary one. */
  const items = (bytes: Uint8Array) => {
    const errors: string[] = [];
    const file = createFile();
    file.onError = (error: unknown) => errors.push(String(error));
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes.slice().buffer, 0));
    file.flush();
    return {
      errors,
      primary: file.getPrimaryItem()?.id,
      items: file.items.filter(Boolean).map((item) => ({
        id: item.id,
        type: item.type,
        extents: (item.extents ?? []).map(({ offset, length }) => ({ offset, length })),
      })),
    };
  };
  const at = (bytes: Uint8Array, offset: number, length: number) =>
    latin1(bytes.subarray(offset, offset + length));

  test('Exif and XMP items are zeroed in place; the image item, its place and every box stay', () => {
    for (const spec of [
      {},
      { exifIn: 'idat' as const },
      { mdat: 'large' as const },
      // mdat to the end of the file (size 0), read as the top level allows.
      { mdat: 'zero' as const },
      { xmpType: 'Application/RDF+XML; charset=utf-8' },
    ]) {
      const input = heic(spec);
      const before = latin1(input);
      expect({ spec, gps: [before.includes(IPHONE_GPS), before.includes(ANDROID_GPS)] }).toEqual({
        spec,
        gps: [true, true],
      });
      const output = stripHeifMetadata(input)!;
      const after = latin1(output);
      const read = items(output);
      const image = read.items.find((item) => item.id === 1)!;
      const exif = read.items.find((item) => item.id === 2)!;
      const xmp = read.items.find((item) => item.id === 3)!;
      expect({
        spec,
        length: output.length,
        gone: [IPHONE_GPS, ANDROID_GPS, DEVICE, 'Exif\0\0MM', 'xmpmeta'].filter((s) =>
          after.includes(s),
        ),
        // Nothing moved: the same boxes at the same places, read by an independent parser.
        boxes: walk(output).map((b) => [b.path, b.start, b.size]),
        read: { errors: read.errors, primary: read.primary, ids: read.items.map((i) => i.id) },
        image: at(output, image.extents[0]!.offset, image.extents[0]!.length),
        zeroed: [exif, xmp].map((item) =>
          output
            .subarray(item.extents[0]!.offset, item.extents[0]!.offset + item.extents[0]!.length)
            .every((b) => b === 0),
        ),
      }).toEqual({
        spec,
        length: input.length,
        gone: [],
        boxes: walk(input).map((b) => [b.path, b.start, b.size]),
        read: { errors: [], primary: 1, ids: [1, 2, 3] },
        image: latin1(HEIC_IMAGE),
        zeroed: [true, true],
      });
      // Only the two items' bytes changed.
      const changed = [...input.keys()].filter((i) => input[i] !== output[i]).length;
      expect(changed).toBeLessThanOrEqual(heicExif().length + heicXmp().length);
    }
  });

  test('an xml box in meta and a top-level uuid lose their payloads, keep their headers', () => {
    const xml = full('xml ', 0, 0, text(`<gps>${IPHONE_GPS}</gps>`));
    const uuid = box('uuid', zeros(16), text(`<xmp>${ANDROID_GPS}</xmp>`));
    const output = stripHeifMetadata(heic({ metaExtra: [xml], after: [uuid] }))!;
    const after = latin1(output);
    expect([
      after.includes(IPHONE_GPS),
      after.includes(ANDROID_GPS),
      after.includes('xml '),
      after.includes('uuid'),
    ]).toEqual([false, false, true, true]);
  });

  test('stripByMime: MP4 family and HEIF are stripped; any other type is the same bytes', () => {
    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);
    expect(stripByMime('image/jpeg', jpeg)).toBe(jpeg);
    expect(latin1(stripByMime('video/quicktime', build(iphone()))!).includes(IPHONE_GPS)).toBe(
      false,
    );
    expect(latin1(stripByMime('image/heic', heic())!).includes(IPHONE_GPS)).toBe(false);
    expect(latin1(stripByMime('image/heif', heic())!).includes(IPHONE_GPS)).toBe(false);
    // A HEIC is never read as a clip (no moov), nor a clip as a HEIC (no top-level meta items).
    expect(stripByMime('video/mp4', heic())).toBeNull();
    expect(stripByMime('image/heic', build(android()))).toBeNull();
  });

  describe('fail closed, in bounded time', () => {
    const good = heic();
    const boxes = walk(good);
    const find = (type: string) => {
      const start = latin1(good).indexOf(type) - 4;
      return { start, size: new DataView(good.buffer).getUint32(start) };
    };
    const iloc = find('iloc');
    const mdat = boxes.find((b) => b.type === 'mdat')!;
    const meta = boxes.find((b) => b.type === 'meta')!;
    // iloc v1 body: version+flags (4), sizes (2), count (2), then per item id (2), method (2),
    // data reference (2), extent count (2), offset (4), length (4): 16 bytes.
    const item = (n: number) => iloc.start + 8 + 4 + 2 + 2 + n * 16;
    const patch = (...writes: [number, number, 8 | 16 | 32][]) => {
      const copy = good.slice();
      const view = new DataView(copy.buffer);
      for (const [where, value, bits] of writes) {
        if (bits === 8) view.setUint8(where, value);
        else if (bits === 16) view.setUint16(where, value);
        else view.setUint32(where, value);
      }
      return copy;
    };
    const exifOffset = new DataView(good.buffer).getUint32(item(1) + 8);
    const infe = find('infe');

    test('what cannot be read whole, or would overwrite structure, is null', () => {
      const cases: Record<string, Uint8Array> = {
        'an infe older than version 2': patch([infe.start + 8, 1, 8]),
        'an iloc newer than version 2': patch([iloc.start + 8, 3, 8]),
        'an iloc field of 2 bytes': patch([iloc.start + 12, 0x24, 8]),
        'metadata placed by another item (method 2)': patch([item(1) + 3, 2, 8]),
        'an unknown construction method': patch([item(1) + 3, 5, 8]),
        'an extent of length 0 ("to the end of its source")': patch([item(1) + 12, 0, 32]),
        'an extent over meta': patch([item(1) + 8, meta.start + 8, 32]),
        "an extent over mdat's header": patch([item(1) + 8, mdat.start, 32]),
        'an extent past the file': patch([item(1) + 8, good.length - 4, 32]),
        'two extents that overlap': patch([item(2) + 8, exifOffset + 4, 32]),
        'Exif in an idat that is not there': patch([item(1) + 3, 1, 8]),
        'two metas': cat(good, full('meta', 0, 0)),
        'no ftyp first': good.subarray(boxes[1]!.start),
        'a meta without iloc': cat(
          boxes[0] ? good.subarray(0, meta.start) : good,
          full('meta', 0, 0, full('hdlr', 0, 0, be32(0), cc('pict'), zeros(12), text('\0'))),
          good.subarray(mdat.start),
        ),
        'a clip, not a still': build(iphone()),
        'a JPEG': Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]),
        'larger than any stored upload': new Uint8Array(MAX_INPUT_BYTES + 1),
      };
      for (const [name, bytes] of Object.entries(cases)) {
        const started = performance.now();
        const result = stripHeifMetadata(bytes);
        const ms = performance.now() - started;
        expect({ name, result, fast: ms < 100 }).toEqual({ name, result: null, fast: true });
      }
    });

    test('an extent across two mdat boxes is refused', () => {
      // The same file with mdat split in two at the Exif item: its bytes then cross a box header.
      const payload = good.subarray(mdat.start + 8, mdat.start + mdat.size);
      const cut = exifOffset - (mdat.start + 8) + 10;
      const split = cat(
        good.subarray(0, mdat.start),
        box('mdat', payload.subarray(0, cut)),
        box('mdat', payload.subarray(cut)),
      );
      expect(stripHeifMetadata(split)).toBeNull();
    });

    test('crafted item and extent counts are refused at once', () => {
      const cases: Record<string, Uint8Array> = {
        'an item count past its iloc': patch([iloc.start + 14, 0xffff, 16]),
        'an extent count past its iloc': patch([item(0) + 6, 0xffff, 16]),
        // Zero-byte extents (no offset, no length) cannot repeat: each would read nothing.
        'zero-byte extents repeated': patch([iloc.start + 12, 0x00, 8], [item(0) + 6, 0xffff, 16]),
        'a meta larger than any image needs': cat(
          good.subarray(0, meta.start),
          full('meta', 0, 0, box('free', zeros(MAX_MOOV_BYTES))),
          good.subarray(mdat.start),
        ),
      };
      for (const [name, bytes] of Object.entries(cases)) {
        const started = performance.now();
        const result = stripHeifMetadata(bytes);
        const ms = performance.now() - started;
        expect({ name, result, fast: ms < 100 }).toEqual({ name, result: null, fast: true });
      }
    });
  });
});
