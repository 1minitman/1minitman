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
//
// Bounded work: the input, `moov` and the boxes per container have ceilings; every count in a
// sample table is checked against its box's bytes and the file before it is used, and chunk
// lengths are computed, not counted, so the work grows with the file's bytes, never with a number
// written in it. The output is one array sized before it is written.

export const CONTAINER_MIMES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/quicktime',
  'audio/mp4',
]);

/** Dropped wherever they are found: user data, item metadata, vendor and XMP boxes. */
const DROPPED = new Set(['udta', 'meta', 'uuid']);
/** Rebuilt child by child, each under its one parent; every other box is copied as it is. */
const REBUILT_CHILD: Readonly<Record<string, string>> = {
  moov: 'trak',
  trak: 'mdia',
  mdia: 'minf',
  minf: 'stbl',
};
/**
 * The largest input read: `media_assets.bytes <= 104857600` is the ceiling every upload limit
 * (`media.upload.max_bytes`) sits under. Anything larger is refused unread.
 */
export const MAX_INPUT_BYTES = 104_857_600;
/**
 * The largest `moov` read. Its sample tables grow with length: an hour of 4K video at 30 frames a
 * second needs well under 8 MiB; a clip is at most 30 seconds.
 */
export const MAX_MOOV_BYTES = 8 * 1024 * 1024;
/** The most boxes one container may hold (the top level of a fragmented file: twice this). */
const MAX_CHILDREN = 4096;
const MAX_TOP_LEVEL = 65_536;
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
    if (boxes.length > (topLevel ? MAX_TOP_LEVEL : MAX_CHILDREN)) {
      throw new Unreadable('more boxes than any file needs');
    }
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

const writeU32 = (into: Uint8Array, at: number, value: number) => {
  into[at] = (value >>> 24) & 0xff;
  into[at + 1] = (value >>> 16) & 0xff;
  into[at + 2] = (value >>> 8) & 0xff;
  into[at + 3] = value & 0xff;
};

/** A box's header for `bodySize` bytes of body: 32-bit size when it fits, else largesize. */
const header = (type: string, bodySize: number): Uint8Array => {
  const large = bodySize + 8 > 0xffffffff;
  const out = new Uint8Array(large ? 16 : 8);
  writeU32(out, 0, large ? 1 : bodySize + 8);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  if (large) {
    const total = bodySize + 16;
    writeU32(out, 8, Math.floor(total / 2 ** 32));
    writeU32(out, 12, total >>> 0);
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
  // Every count is bounded by the bytes of its own box before anything is read or looped over.
  const wide = stco.type === 'co64';
  const chunkCount = u32(bytes, stco.start + stco.header + 4);
  if (chunkCount * (wide ? 8 : 4) > stco.size - stco.header - 8) {
    throw new Unreadable('a chunk count past its box');
  }
  const fixedSize = u32(bytes, stsz.start + stsz.header + 4);
  const sampleCount = u32(bytes, stsz.start + stsz.header + 8);
  if (fixedSize === 0 && sampleCount * 4 > stsz.size - stsz.header - 12) {
    throw new Unreadable('a sample count past its box');
  }
  // With one size for every sample, the samples together cannot be more than the file.
  if (fixedSize !== 0 && sampleCount * fixedSize > bytes.length) {
    throw new Unreadable('samples larger than the file');
  }
  const runs = u32(bytes, stsc.start + stsc.header + 4);
  if (runs * 12 > stsc.size - stsc.header - 8) throw new Unreadable('a run count past its box');

  // Samples per chunk: each run covers chunks [first, next), in order, so this is one pass.
  const perChunk = new Float64Array(chunkCount);
  for (let r = 0; r < runs; r += 1) {
    const at = stsc.start + stsc.header + 8 + r * 12;
    const first = u32(bytes, at);
    const samples = u32(bytes, at + 4);
    const next = r + 1 < runs ? u32(bytes, at + 12) : chunkCount + 1;
    if (first < 1 || next < first) throw new Unreadable('stsc out of order');
    perChunk.fill(samples, Math.min(first - 1, chunkCount), Math.min(next - 1, chunkCount));
  }

  const ranges: [number, number][] = [];
  let sample = 0;
  let total = 0;
  for (let chunk = 0; chunk < chunkCount; chunk += 1) {
    const at = stco.start + stco.header + 8 + chunk * (wide ? 8 : 4);
    const offset = wide ? u64(bytes, at) : u32(bytes, at);
    const count = perChunk[chunk]!;
    if (sample + count > sampleCount) throw new Unreadable('more samples in chunks than in stsz');
    let length: number;
    if (fixedSize !== 0) {
      length = count * fixedSize;
    } else {
      // Bounded: sampleCount entries fit in stsz, and `sample` only grows to sampleCount.
      length = 0;
      for (let s = sample; s < sample + count; s += 1) {
        length += u32(bytes, stsz.start + stsz.header + 12 + s * 4);
        if (offset + length > bytes.length) throw new Unreadable('a chunk outside the file');
      }
    }
    sample += count;
    if (offset + length > bytes.length) throw new Unreadable('a chunk outside the file');
    // Chunks do not overlap, so together they are never more than the file.
    total += length;
    if (total > bytes.length) throw new Unreadable('chunks larger than the file');
    if (length > 0) ranges.push([offset, offset + length]);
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

/** What the output is made of, sized before a byte is written. */
type Node =
  | { kind: 'copy'; from: number; to: number }
  | { kind: 'bytes'; data: Uint8Array }
  | { kind: 'box'; head: Uint8Array; children: Node[]; size: number }
  | { kind: 'offsets'; box: Box; wide: boolean; count: number };

const nodeSize = (node: Node): number =>
  node.kind === 'copy'
    ? node.to - node.from
    : node.kind === 'bytes'
      ? node.data.length
      : node.kind === 'box'
        ? node.size
        : node.box.size;

const strip = (input: Uint8Array): Uint8Array => {
  if (input.length > MAX_INPUT_BYTES) throw new Unreadable('larger than any stored upload');
  const top = children(input, 0, input.length, true);
  const moovs = top.filter((box) => box.type === 'moov');
  if (moovs.length !== 1) throw new Unreadable('not exactly one moov');
  const moov = moovs[0]!;
  if (moov.size > MAX_MOOV_BYTES) throw new Unreadable('a moov larger than any clip needs');
  const moovEnd = moov.start + moov.size;
  const traks = childrenOf(input, moov).filter((box) => box.type === 'trak');
  if (traks.length === 0) throw new Unreadable('a moov without tracks');
  const tracks: Track[] = traks.map((box) => ({
    box,
    id: trackId(input, box),
    metadata: isMetadataTrack(input, box),
  }));
  const droppedIds = new Set(tracks.filter((t) => t.metadata).map((t) => t.id));
  if (droppedIds.size === tracks.length) throw new Unreadable('only metadata tracks');

  // Bytes removed, at their position in the input: each later offset moves back by them.
  const removed: [number, number][] = [];

  /** A rebuilt container: its kept children, rebuilt or copied, under a new header. */
  const rebuild = (box: Box): Node => {
    const kept: Node[] = [];
    for (const child of childrenOf(input, box)) {
      if (DROPPED.has(child.type)) {
        removed.push([child.start, child.size]);
        continue;
      }
      if (box.type === 'moov' && child.type === 'trak' && droppedIds.has(trackId(input, child))) {
        removed.push([child.start, child.size]);
        continue;
      }
      if (box.type === 'trak' && child.type === 'tref') {
        const tref = rebuildTref(child);
        if (tref) kept.push(tref);
        continue;
      }
      // Only the one box each level holds is rebuilt (moov → trak → mdia → minf → stbl), so the
      // depth is fixed whatever the file nests.
      if (REBUILT_CHILD[box.type] === child.type) {
        kept.push(rebuild(child));
        continue;
      }
      if (box.type === 'stbl' && (child.type === 'stco' || child.type === 'co64')) {
        const wide = child.type === 'co64';
        const count = u32(input, child.start + child.header + 4);
        if (count * (wide ? 8 : 4) > child.size - child.header - 8) {
          throw new Unreadable('a chunk offset table past its box');
        }
        kept.push({ kind: 'offsets', box: child, wide, count });
        continue;
      }
      kept.push({ kind: 'copy', from: child.start, to: child.start + child.size });
    }
    const body = kept.reduce((sum, node) => sum + nodeSize(node), 0);
    const head = header(box.type, body);
    if (head.length + body > box.size) throw new Unreadable('a rebuilt box grew');
    return { kind: 'box', head, children: kept, size: head.length + body };
  };

  /** tref without the references to dropped tracks; an emptied type, and an emptied tref, go. */
  const rebuildTref = (tref: Box): Node | null => {
    const kinds: Uint8Array[] = [];
    for (const kind of childrenOf(input, tref)) {
      const ids: number[] = [];
      for (let at = kind.start + kind.header; at + 4 <= kind.start + kind.size; at += 4) {
        const id = u32(input, at);
        if (!droppedIds.has(id)) ids.push(id);
      }
      if (ids.length === 0) continue;
      const head = header(kind.type, ids.length * 4);
      const out = new Uint8Array(head.length + ids.length * 4);
      out.set(head);
      ids.forEach((id, i) => writeU32(out, head.length + i * 4, id));
      kinds.push(out);
    }
    if (kinds.length === 0) return null;
    const body = kinds.reduce((sum, part) => sum + part.length, 0);
    const head = header('tref', body);
    const out = new Uint8Array(head.length + body);
    out.set(head);
    let at = head.length;
    for (const part of kinds) {
      out.set(part, at);
      at += part.length;
    }
    return { kind: 'bytes', data: out };
  };

  // The top level: moov rebuilt, every other kept box copied as it is.
  const nodes: Node[] = [];
  for (const box of top) {
    if (DROPPED.has(box.type)) {
      removed.push([box.start, box.size]);
      continue;
    }
    if (box.type !== 'moov') {
      nodes.push({ kind: 'copy', from: box.start, to: box.start + box.size });
      continue;
    }
    const listedBefore = removed.length;
    const rebuilt = rebuild(box);
    // Everything removed inside moov (dropped boxes, tref entries, a shorter header) counts as one
    // range at moov's start: no chunk offset may point inside moov.
    removed.length = listedBefore;
    const shrunk = box.size - nodeSize(rebuilt);
    if (shrunk < 0) throw new Unreadable('moov accounting');
    if (shrunk > 0) removed.push([box.start, shrunk]);
    nodes.push(rebuilt);
  }

  if (removed.length > 0 && top.some((box) => box.type === 'moof')) {
    throw new Unreadable('a fragmented file would need its fragments moved');
  }

  // Removed ranges are disjoint (top-level boxes, and one range for moov): sorted, with running
  // totals, each offset's shift is a binary search.
  removed.sort((a, b) => a[0] - b[0]);
  const before: number[] = [0];
  for (const [, length] of removed) before.push(before[before.length - 1]! + length);
  const shiftOf = (offset: number): number => {
    let low = 0;
    let high = removed.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (removed[mid]![0] <= offset) low = mid + 1;
      else high = mid;
    }
    if (low === 0) return 0;
    const [at, length] = removed[low - 1]!;
    if (offset < at + length) throw new Unreadable('an offset into removed bytes');
    return before[low]!;
  };
  /** Sample data lives outside moov and outside anything removed. */
  const moved = (offset: number): number => {
    if (offset >= input.length) throw new Unreadable('a chunk offset past the file');
    if (offset >= moov.start && offset < moovEnd)
      throw new Unreadable('a chunk offset inside moov');
    return offset - shiftOf(offset);
  };

  // One pre-sized output, written node by node (depth at most six).
  const total = nodes.reduce((sum, node) => sum + nodeSize(node), 0);
  const output = new Uint8Array(total);
  const write = (node: Node, at: number): number => {
    switch (node.kind) {
      case 'copy':
        output.set(input.subarray(node.from, node.to), at);
        return at + node.to - node.from;
      case 'bytes':
        output.set(node.data, at);
        return at + node.data.length;
      case 'box': {
        output.set(node.head, at);
        let next = at + node.head.length;
        for (const child of node.children) next = write(child, next);
        return next;
      }
      case 'offsets': {
        const { box, wide, count } = node;
        output.set(input.subarray(box.start, box.start + box.size), at);
        for (let i = 0; i < count; i += 1) {
          const rel = box.header + 8 + i * (wide ? 8 : 4);
          const value = moved(wide ? u64(input, box.start + rel) : u32(input, box.start + rel));
          if (wide) {
            writeU32(output, at + rel, Math.floor(value / 2 ** 32));
            writeU32(output, at + rel + 4, value >>> 0);
          } else {
            writeU32(output, at + rel, value);
          }
        }
        return at + box.size;
      }
    }
  };
  let at = 0;
  for (const node of nodes) at = write(node, at);

  // Dropped tracks' samples are zeroed where they now sit (same length, so nothing moves). Each
  // range lies in kept bytes outside moov, in one piece.
  for (const track of tracks.filter((t) => t.metadata)) {
    for (const [from, to] of chunkRanges(input, track.box)) {
      if (from < moovEnd && to > moov.start) throw new Unreadable('a chunk inside moov');
      const first = moved(from);
      if (moved(to - 1) - first !== to - 1 - from)
        throw new Unreadable('a chunk across removed bytes');
      output.fill(0, first, first + (to - from));
    }
  }
  return output;
};

// ---- HEIC and HEIF stills (P-1482, TRX-1257, GAP-MOD04-58) ---------------------------------------
//
// A HEIC photo is the same box format, but its top-level `meta` is the image itself (the items,
// where their bytes are, their properties), so nothing there is dropped. Its Exif and XMP are
// items: an `infe` of type `Exif`, or of type `mime` with an XMP content type, whose bytes `iloc`
// places in `mdat` (construction method 0) or in `idat` (method 1). Those bytes are overwritten
// with zeros where they are, the same length, so no box, size or offset moves and the image items
// are untouched; an `xml ` box in `meta` and a top-level `uuid` box keep their headers and lose
// their payloads. Fail closed: no single `meta`, no `iinf` or `iloc`, an `infe` older than version
// 2 (no item type), an `iloc` newer than version 2 or with a field size other than 0, 4 or 8,
// metadata placed by another item (method 2), an extent of length 0 (which means "to the end of
// its source"; refused rather than guessed), an extent outside one `mdat` payload or the `idat`
// payload (so a box header or the image's own structure is never overwritten), or two extents
// that share bytes, gives null. Bounded as above: the input and `meta` have ceilings, and every item and extent
// count is checked against the bytes of `iloc` before it is looped over.

export const HEIF_MIMES: ReadonlySet<string> = new Set(['image/heic', 'image/heif']);

const XMP_CONTENT = /rdf\+xml|xmp/iu;

/** A box's payload must hold `length` more bytes at `at`. */
const need = (at: number, length: number, end: number) => {
  if (at + length > end) throw new Unreadable('a field past its box');
};

const u16 = (bytes: Uint8Array, at: number): number => {
  if (at + 2 > bytes.length) throw new Unreadable('u16 past the end');
  return (bytes[at]! << 8) | bytes[at + 1]!;
};

/** A big-endian unsigned integer of 0, 4 or 8 bytes (iloc's field sizes). */
const sized = (bytes: Uint8Array, at: number, size: number): number =>
  size === 0 ? 0 : size === 4 ? u32(bytes, at) : u64(bytes, at);

/** The null-terminated string at `at`, and where the next field starts. */
const cstring = (bytes: Uint8Array, at: number, end: number): [string, number] => {
  const stop = bytes.subarray(at, end).indexOf(0);
  if (stop < 0) throw new Unreadable('a string past its box');
  return [String.fromCharCode(...bytes.subarray(at, at + Math.min(stop, 256))), at + stop + 1];
};

/** The ids of the Exif and XMP items in `iinf`. */
const metadataItems = (bytes: Uint8Array, iinf: Box): Set<number> => {
  const body = iinf.start + iinf.header;
  const end = iinf.start + iinf.size;
  need(body, 4, end);
  const version = bytes[body]!;
  const first = body + 4 + (version === 0 ? 2 : 4);
  need(body + 4, first - body - 4, end);
  const ids = new Set<number>();
  for (const infe of children(bytes, first, end)) {
    if (infe.type !== 'infe') continue;
    const at = infe.start + infe.header;
    const infeEnd = infe.start + infe.size;
    need(at, 4, infeEnd);
    const infeVersion = bytes[at]!;
    if (infeVersion < 2) throw new Unreadable('an infe without an item type');
    const wide = infeVersion >= 3;
    const typeAt = at + 4 + (wide ? 4 : 2) + 2;
    need(at + 4, typeAt + 4 - at - 4, infeEnd);
    const id = wide ? u32(bytes, at + 4) : u16(bytes, at + 4);
    const itemType = fourcc(bytes, typeAt);
    if (itemType === 'Exif') ids.add(id);
    if (itemType === 'mime') {
      const [, afterName] = cstring(bytes, typeAt + 4, infeEnd);
      const [contentType] = cstring(bytes, afterName, infeEnd);
      if (XMP_CONTENT.test(contentType)) ids.add(id);
    }
  }
  return ids;
};

/** Each metadata item's byte ranges in the file, from `iloc` (versions 0 to 2). */
const itemRanges = (
  bytes: Uint8Array,
  iloc: Box,
  items: Set<number>,
  places: { mdats: Box[]; idat: Box | undefined },
): [number, number][] => {
  const end = iloc.start + iloc.size;
  let at = iloc.start + iloc.header;
  need(at, 6, end);
  const version = bytes[at]!;
  if (version > 2) throw new Unreadable('an iloc newer than version 2');
  at += 4;
  const offsetSize = bytes[at]! >> 4;
  const lengthSize = bytes[at]! & 0x0f;
  const baseSize = bytes[at + 1]! >> 4;
  const indexSize = version >= 1 ? bytes[at + 1]! & 0x0f : 0;
  for (const size of [offsetSize, lengthSize, baseSize, indexSize]) {
    if (size !== 0 && size !== 4 && size !== 8) throw new Unreadable('an iloc field size');
  }
  at += 2;
  const idSize = version < 2 ? 2 : 4;
  need(at, idSize, end);
  const count = version < 2 ? u16(bytes, at) : u32(bytes, at);
  at += idSize;
  // The fewest bytes an item takes: its id, method (v1+), data reference, base and extent count.
  const itemBytes = idSize + (version >= 1 ? 2 : 0) + 2 + baseSize + 2;
  if (count * itemBytes > end - at) throw new Unreadable('an item count past its iloc');
  const extentBytes = indexSize + offsetSize + lengthSize;
  const ranges: [number, number][] = [];
  for (let i = 0; i < count; i += 1) {
    need(at, itemBytes, end);
    const id = version < 2 ? u16(bytes, at) : u32(bytes, at);
    at += idSize;
    const method = version >= 1 ? bytes[at + 1]! & 0x0f : 0;
    if (version >= 1) at += 2;
    at += 2; // data_reference_index
    const base = sized(bytes, at, baseSize);
    at += baseSize;
    const extents = u16(bytes, at);
    at += 2;
    // Every extent is read from iloc's bytes: never more than fit, and never a loop that reads none.
    if (extents * extentBytes > end - at || (extentBytes === 0 && extents > 1)) {
      throw new Unreadable('an extent count past its iloc');
    }
    for (let e = 0; e < extents; e += 1) {
      at += indexSize;
      const offset = sized(bytes, at, offsetSize);
      at += offsetSize;
      const length = sized(bytes, at, lengthSize);
      at += lengthSize;
      if (!items.has(id)) continue;
      if (method === 2) throw new Unreadable('metadata placed by another item');
      // Length 0 is "to the end of the source": refused rather than guessed.
      if (length === 0) throw new Unreadable('metadata to the end of its source');
      let from: number;
      let within: Box[];
      if (method === 1) {
        if (!places.idat) throw new Unreadable('metadata in an idat that is not there');
        from = places.idat.start + places.idat.header + base + offset;
        within = [places.idat];
      } else if (method === 0) {
        from = base + offset;
        within = places.mdats;
      } else {
        throw new Unreadable('an unknown construction method');
      }
      // Only sample data is overwritten, never a box header or the image's own structure.
      const inside = within.some(
        (box) => from >= box.start + box.header && from + length <= box.start + box.size,
      );
      if (!inside) throw new Unreadable('metadata outside its data box');
      ranges.push([from, from + length]);
    }
  }
  return ranges;
};

/**
 * A HEIC or HEIF still with its Exif and XMP bytes zeroed in place, or null when it cannot be read
 * whole. The caller refuses an upload this answers null for.
 */
export const stripHeifMetadata = (input: Uint8Array): Uint8Array | null => {
  try {
    return stripHeif(input);
  } catch (error) {
    if (error instanceof Unreadable) return null;
    throw error;
  }
};

const stripHeif = (input: Uint8Array): Uint8Array => {
  if (input.length > MAX_INPUT_BYTES) throw new Unreadable('larger than any stored upload');
  const top = children(input, 0, input.length, true);
  if (top[0]?.type !== 'ftyp') throw new Unreadable('no ftyp first');
  const metas = top.filter((box) => box.type === 'meta');
  if (metas.length !== 1) throw new Unreadable('not exactly one meta');
  const meta = metas[0]!;
  if (meta.size > MAX_MOOV_BYTES) throw new Unreadable('a meta larger than any image needs');
  // meta is a full box: its children start after the version and flags.
  const inside = children(input, meta.start + meta.header + 4, meta.start + meta.size);
  const one = (type: string) => {
    const found = inside.filter((box) => box.type === type);
    if (found.length > 1) throw new Unreadable(`two ${type}`);
    return found[0];
  };
  const iinf = one('iinf');
  const iloc = one('iloc');
  if (!iinf || !iloc) throw new Unreadable('a meta without iinf or iloc');
  const places = { mdats: top.filter((box) => box.type === 'mdat'), idat: one('idat') };
  const output = Uint8Array.from(input);
  // Items do not share bytes: sorted, each must end before the next starts, so the bytes zeroed
  // are never more than the file.
  const ranges = itemRanges(input, iloc, metadataItems(input, iinf), places).sort(
    (a, b) => a[0] - b[0],
  );
  for (const [i, [from, to]] of ranges.entries()) {
    if (i > 0 && from < ranges[i - 1]![1]) throw new Unreadable('metadata extents that overlap');
    output.fill(0, from, to);
  }
  for (const xml of inside.filter((box) => box.type === 'xml ')) {
    output.fill(
      0,
      Math.min(xml.start + xml.header + 4, xml.start + xml.size),
      xml.start + xml.size,
    );
  }
  for (const uuid of top.filter((box) => box.type === 'uuid')) {
    output.fill(
      0,
      Math.min(uuid.start + uuid.header + 16, uuid.start + uuid.size),
      uuid.start + uuid.size,
    );
  }
  return output;
};

/**
 * The rendition without its metadata when its type carries it in boxes (MP4, QuickTime, M4A,
 * HEIC, HEIF), the same bytes for any other type, or null when it cannot be read whole.
 */
export const stripByMime = (mime: string, bytes: Uint8Array): Uint8Array | null => {
  if (CONTAINER_MIMES.has(mime)) return stripMp4Metadata(bytes);
  if (HEIF_MIMES.has(mime)) return stripHeifMetadata(bytes);
  return bytes;
};
