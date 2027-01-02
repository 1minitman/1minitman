// P-1481 (TRX-1256, GAP-MOD04-47): the location and device metadata of an MP4, QuickTime or M4A
// file, removed without re-encoding. A phone's clip carries where and on what it was recorded:
// QuickTime's `©xyz` and 3GPP's `loci` in `udta`, Apple's `com.apple.quicktime.location.ISO6709`,
// make and model in `meta` (mdta keys), XMP in a `uuid` box, and timed metadata tracks (`mebx`,
// `camm`, `gpmd`) whose samples in `mdat` can hold positions. This walks the ISO base media file
// format's boxes (ISO/IEC 14496-12) and writes the same file without them:
//
//   * `udta`, `meta` and `uuid` boxes are dropped at the top level and in every container below
//     `moov` that is rebuilt (`moov`, `trak`, `mdia`, `minf`, `stbl`);
//   * a timed metadata track (handler `meta`, or a metadata sample entry) is dropped, its sample
//     bytes in `mdat` are overwritten with zeros (same length, so no offset moves), and every
//     `tref` entry in the other tracks that names it is removed (an emptied reference type, and
//     an emptied `tref`, go too); `mvhd`'s next_track_ID stays above every track left;
//   * every enclosing box size is written again, and every chunk offset (`stco`, `co64`) moves
//     back by the bytes removed before it (a camera writes `moov` before `mdat`).
//
// Fail closed: a file it cannot read whole (a box that overflows its parent or the file, no
// `moov` or more than one, a chunk offset outside the file or into removed bytes, a fragmented
// file it would have to shift) gives null, and the caller refuses the upload. Nothing here passes
// bytes through unread.

export const CONTAINER_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/quicktime',
  'audio/mp4',
]);

/** Dropped wherever they are found: user data, item metadata, vendor and XMP boxes. */
const DROPPED = new Set(['udta', 'meta', 'uuid']);
/** Rebuilt child by child; every other box is copied as it is. */
const REBUILT = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);
/** Sample entries of timed metadata (QuickTime `mebx`, Google `camm`, GoPro `gpmd`, ISO `mett`…). */
const METADATA_ENTRIES = new Set(['mebx', 'camm', 'gpmd', 'mett', 'metx', 'urim', 'stpp']);

class Unreadable extends Error {}

interface Box {
  type: string;
  /** Offset of the box's first byte in the input. */
  start: number;
  /** Header length (8, or 16 with a largesize). */
  header: number;
  /** Whole length, header included. */
  size: number;
}

const u32 = (bytes: Uint8Array, at: number): number => {
  if (at + 4 > bytes.length) throw new Unreadable('u32 past the end');
  return (
    ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
  );
};

const u64 = (bytes: Uint8Array, at: number): number => {
  const high = u32(bytes, at);
  const low = u32(bytes, at + 4);
  const value = high * 2 ** 32 + low;
  if (!Number.isSafeInteger(value)) throw new Unreadable('a 64-bit value too large');
  return value;
};

const fourcc = (bytes: Uint8Array, at: number): string => {
  if (at + 4 > bytes.length) throw new Unreadable('type past the end');
  return String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
};

/** The boxes between `from` and `to`; each must fit. Size 0 ("to the end") only where allowed. */
const children = (bytes: Uint8Array, from: number, to: number, topLevel = false): Box[] => {
  const boxes: Box[] = [];
  let at = from;
  while (at < to) {
    if (to - at < 8) throw new Unreadable('a box header past its parent');
    let size = u32(bytes, at);
    const type = fourcc(bytes, at + 4);
    let header = 8;
    if (size === 1) {
      if (to - at < 16) throw new Unreadable('a largesize past its parent');
      size = u64(bytes, at + 8);
      header = 16;
    } else if (size === 0) {
      if (!topLevel) throw new Unreadable('a size-0 box inside another');
      size = to - at;
    }
    if (size < header || at + size > to) throw new Unreadable(`${type} overflows its parent`);
    boxes.push({ type, start: at, header, size });
    at += size;
  }
  return boxes;
};

const childrenOf = (bytes: Uint8Array, box: Box) =>
  children(bytes, box.start + box.header, box.start + box.size);

const find = (bytes: Uint8Array, box: Box, type: string) =>
  childrenOf(bytes, box).find((child) => child.type === type);

const path = (bytes: Uint8Array, box: Box, ...types: string[]): Box | undefined => {
  let current: Box | undefined = box;
  for (const type of types) current = current ? find(bytes, current, type) : undefined;
  return current;
};

/** A box's header for `size` bytes of body and header: 32-bit when it fits, else largesize. */
const header = (type: string, bodySize: number): number[] => {
  const out: number[] = [];
  const push32 = (value: number) =>
    out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
  const name = [...type].map((char) => char.charCodeAt(0));
  if (bodySize + 8 <= 0xffffffff) {
    push32(bodySize + 8);
    out.push(...name);
  } else {
    push32(1);
    out.push(...name);
    const total = bodySize + 16;
    push32(Math.floor(total / 2 ** 32));
    push32(total >>> 0);
  }
  return out;
};

interface Track {
  box: Box;
  id: number;
  metadata: boolean;
}

/** tkhd's track_ID (version 0: after two 32-bit times; version 1: after two 64-bit times). */
const trackId = (bytes: Uint8Array, trak: Box): number => {
  const tkhd = find(bytes, trak, 'tkhd');
  if (!tkhd) throw new Unreadable('a track without tkhd');
  const body = tkhd.start + tkhd.header;
  return u32(bytes, body + (bytes[body] === 1 ? 20 : 12));
};

const isMetadataTrack = (bytes: Uint8Array, trak: Box): boolean => {
  const hdlr = path(bytes, trak, 'mdia', 'hdlr');
  if (!hdlr) throw new Unreadable('a track without hdlr');
  if (fourcc(bytes, hdlr.start + hdlr.header + 8) === 'meta') return true;
  const stsd = path(bytes, trak, 'mdia', 'minf', 'stbl', 'stsd');
  if (!stsd) return false;
  // stsd: full box (4), entry count (4), then the entries.
  const entries = children(bytes, stsd.start + stsd.header + 8, stsd.start + stsd.size);
  return entries.some((entry) => METADATA_ENTRIES.has(entry.type));
};

/** Each chunk's byte range in the input, from stsc, stsz and stco or co64. */
const chunkRanges = (bytes: Uint8Array, trak: Box): [number, number][] => {
  const stbl = path(bytes, trak, 'mdia', 'minf', 'stbl');
  if (!stbl) throw new Unreadable('a track without stbl');
  const stsc = find(bytes, stbl, 'stsc');
  const stsz = find(bytes, stbl, 'stsz');
  const stco = find(bytes, stbl, 'stco') ?? find(bytes, stbl, 'co64');
  if (!stsc || !stsz || !stco) throw new Unreadable('a sample table without stsc, stsz or stco');
  const wide = stco.type === 'co64';
  const chunkCount = u32(bytes, stco.start + stco.header + 4);
  const offsets: number[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const at = stco.start + stco.header + 8 + i * (wide ? 8 : 4);
    offsets.push(wide ? u64(bytes, at) : u32(bytes, at));
  }
  const fixedSize = u32(bytes, stsz.start + stsz.header + 4);
  const sampleCount = u32(bytes, stsz.start + stsz.header + 8);
  const sizeOf = (sample: number) =>
    fixedSize !== 0 ? fixedSize : u32(bytes, stsz.start + stsz.header + 12 + sample * 4);
  const runs = u32(bytes, stsc.start + stsc.header + 4);
  const perChunk: number[] = new Array<number>(chunkCount).fill(0);
  for (let r = 0; r < runs; r += 1) {
    const at = stsc.start + stsc.header + 8 + r * 12;
    const first = u32(bytes, at);
    const samples = u32(bytes, at + 4);
    const next = r + 1 < runs ? u32(bytes, at + 12) : chunkCount + 1;
    if (first < 1 || next < first) throw new Unreadable('stsc out of order');
    for (let chunk = first; chunk < next && chunk <= chunkCount; chunk += 1) {
      perChunk[chunk - 1] = samples;
    }
  }
  const ranges: [number, number][] = [];
  let sample = 0;
  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    let length = 0;
    for (let s = 0; s < perChunk[chunk]!; s += 1) {
      if (sample >= sampleCount) throw new Unreadable('more samples in chunks than in stsz');
      length += sizeOf(sample);
      sample += 1;
    }
    ranges.push([offsets[chunk]!, offsets[chunk]! + length]);
  }
  return ranges;
};

/**
 * The file without its metadata, or null when it cannot be read whole. See the header: the caller
 * refuses an upload this answers null for.
 */
export const stripMp4Metadata = (input: Uint8Array): Uint8Array | null => {
  try {
    return strip(input);
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
};

const strip = (input: Uint8Array): Uint8Array => {
  const top = children(input, 0, input.length, true);
  const moovs = top.filter((box) => box.type === 'moov');
  if (moovs.length !== 1) throw new Unreadable('not exactly one moov');
  const moov = moovs[0]!;
  const traks = childrenOf(input, moov).filter((box) => box.type === 'trak');
  if (traks.length === 0) throw new Unreadable('a moov without tracks');
  const tracks: Track[] = traks.map((box) => ({
    box,
    id: trackId(input, box),
    metadata: isMetadataTrack(input, box),
  }));
  const droppedIds = new Set(tracks.filter((t) => t.metadata).map((t) => t.id));
  if (droppedIds.size === tracks.length) throw new Unreadable('only metadata tracks');

  // Dropped tracks' samples are zeroed in a copy, so mdat keeps its length and every offset.
  const bytes = Uint8Array.from(input);
  for (const track of tracks.filter((t) => t.metadata)) {
    for (const [from, to] of chunkRanges(input, track.box)) {
      if (from < 0 || to > input.length || from > to)
        throw new Unreadable('a chunk outside the file');
      bytes.fill(0, from, to);
    }
  }

  // Bytes removed, at their position in the input: each later offset moves back by them.
  const removed: [number, number][] = [];
  const removedBefore = (offset: number) => {
    let shift = 0;
    for (const [at, length] of removed) {
      if (offset >= at && offset < at + length)
        throw new Unreadable('an offset into removed bytes');
      if (at + length <= offset) shift += length;
    }
    return shift;
  };

  /** Appends input bytes [from, to) to a body, one at a time (moov is small; mdat is sliced). */
  const copy = (from: number, to: number, into: number[]) => {
    for (let i = from; i < to; i += 1) into.push(bytes[i]!);
  };
  const append = (into: number[], more: number[]) => {
    for (const value of more) into.push(value);
  };

  /** Chunk offsets to write once every removed range is known: where, how wide, the old value. */
  const offsetTables: { into: number[]; at: number; wide: boolean; original: number }[] = [];

  /** A rebuilt container: its kept children, rebuilt or copied, under a new header. */
  const rebuild = (box: Box, into: number[]): void => {
    const body: number[] = [];
    for (const child of childrenOf(input, box)) {
      if (DROPPED.has(child.type)) {
        removed.push([child.start, child.size]);
        continue;
      }
      if (child.type === 'trak' && droppedIds.has(trackId(input, child))) {
        removed.push([child.start, child.size]);
        continue;
      }
      if (child.type === 'tref') {
        rebuildTref(child, body);
        continue;
      }
      if (REBUILT.has(child.type)) {
        rebuild(child, body);
        continue;
      }
      if (child.type === 'stco' || child.type === 'co64') {
        const wide = child.type === 'co64';
        const count = u32(input, child.start + child.header + 4);
        if (child.header + 8 + count * (wide ? 8 : 4) > child.size) {
          throw new Unreadable('a chunk offset table past its box');
        }
        const startInBody = body.length;
        copy(child.start, child.start + child.size, body);
        for (let i = 0; i < count; i += 1) {
          const rel = child.header + 8 + i * (wide ? 8 : 4);
          offsetTables.push({
            into: body,
            at: startInBody + rel,
            wide,
            original: wide ? u64(input, child.start + rel) : u32(input, child.start + rel),
          });
        }
        continue;
      }
      copy(child.start, child.start + child.size, body);
    }
    const head = header(box.type, body.length);
    if (head.length + body.length > box.size) throw new Unreadable('a rebuilt box grew');
    const before = into.length;
    append(into, head);
    // The offset tables in `body` now sit after the header in `into`.
    for (const table of offsetTables) {
      if (table.into === body) {
        table.into = into;
        table.at += before + head.length;
      }
    }
    append(into, body);
  };

  /** tref without the references to dropped tracks; an emptied type, and an emptied tref, go. */
  const rebuildTref = (tref: Box, into: number[]): void => {
    const body: number[] = [];
    for (const kind of childrenOf(input, tref)) {
      const kept: number[] = [];
      for (let at = kind.start + kind.header; at < kind.start + kind.size; at += 4) {
        const id = u32(input, at);
        if (!droppedIds.has(id)) kept.push(id);
      }
      if (kept.length === 0) continue;
      append(body, header(kind.type, kept.length * 4));
      for (const id of kept)
        body.push((id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff);
    }
    if (body.length > 0) append(into, [...header('tref', body.length), ...body]);
  };

  // The top level: moov rebuilt in memory, every other kept box sliced as it is.
  const pieces: (Uint8Array | number[])[] = [];
  for (const box of top) {
    if (DROPPED.has(box.type)) {
      removed.push([box.start, box.size]);
      continue;
    }
    if (box.type !== 'moov') {
      pieces.push(bytes.subarray(box.start, box.start + box.size));
      continue;
    }
    const rebuilt: number[] = [];
    const listedBefore = removed.reduce((sum, [, length]) => sum + length, 0);
    rebuild(box, rebuilt);
    const listed = removed.reduce((sum, [, length]) => sum + length, 0) - listedBefore;
    // What shrank in moov beyond the dropped boxes (tref entries, a header made shorter) counts
    // at moov's start for the offsets after it.
    const unlisted = box.size - rebuilt.length - listed;
    if (unlisted < 0) throw new Unreadable('moov accounting');
    if (unlisted > 0) removed.push([box.start, unlisted]);
    pieces.push(rebuilt);
  }

  if (removed.length > 0 && top.some((box) => box.type === 'moof')) {
    throw new Unreadable('a fragmented file would need its fragments moved');
  }

  // Chunk offsets: each moves back by the bytes removed before it.
  for (const table of offsetTables) {
    if (table.original >= input.length) throw new Unreadable('a chunk offset past the file');
    // Sample data lives outside moov (in mdat); an offset into the box being rebuilt is refused.
    if (table.original >= moov.start && table.original < moov.start + moov.size) {
      throw new Unreadable('a chunk offset inside moov');
    }
    const value = table.original - removedBefore(table.original);
    const target = table.into;
    const write32 = (at: number, part: number) => {
      for (let b = 0; b < 4; b += 1) target[at + b] = (part >>> (24 - b * 8)) & 0xff;
    };
    if (table.wide) {
      write32(table.at, Math.floor(value / 2 ** 32));
      write32(table.at + 4, value >>> 0);
    } else {
      write32(table.at, value);
    }
  }

  const length = pieces.reduce((sum, piece) => sum + piece.length, 0);
  const output = new Uint8Array(length);
  let at = 0;
  for (const piece of pieces) {
    output.set(piece, at);
    at += piece.length;
  }
  return output;
};
