// P-1481 (TRX-1256, GAP-MOD04-47): synthetic ISO-BMFF files for the worker's tests, built box by
// box in the layouts phones write (no real clip: this repository is public and a real clip carries
// where and on what it was recorded). Used by mp4-metadata.test.ts and the media.process tests.

// ---- a small ISO-BMFF writer --------------------------------------------------------------------

/** A four-character code as bytes (latin-1: `©xyz` is 0xA9 then xyz). */
export const cc = (type: string) => Uint8Array.from([...type].map((char) => char.charCodeAt(0)));
export const text = (value: string) => new TextEncoder().encode(value);
export const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
export const be32 = (value: number) =>
  Uint8Array.of((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
export const be16 = (value: number) => Uint8Array.of((value >>> 8) & 0xff, value & 0xff);
export const zeros = (length: number) => new Uint8Array(length);
export const box = (type: string, ...body: Uint8Array[]) => {
  const inner = cat(...body);
  return cat(be32(inner.length + 8), cc(type), inner);
};
export const full = (type: string, version: number, flags: number, ...body: Uint8Array[]) =>
  box(
    type,
    Uint8Array.of(version, (flags >>> 16) & 0xff, (flags >>> 8) & 0xff, flags & 0xff),
    ...body,
  );
/** A box with a 64-bit largesize header. */
export const large = (type: string, ...body: Uint8Array[]) => {
  const inner = cat(...body);
  return cat(be32(1), cc(type), be32(0), be32(inner.length + 16), inner);
};

export const UNITY = cat(
  be32(0x10000),
  be32(0),
  be32(0),
  be32(0),
  be32(0x10000),
  be32(0),
  be32(0),
  be32(0),
  be32(0x40000000),
);

export const mvhd = (nextTrackId: number) =>
  full(
    'mvhd',
    0,
    0,
    be32(0),
    be32(0),
    be32(1000),
    be32(1000),
    be32(0x10000),
    be16(0x100),
    zeros(10),
    UNITY,
    zeros(24),
    be32(nextTrackId),
  );

export type Kind = 'video' | 'audio' | 'metadata';
export interface TrackSpec {
  id: number;
  kind: Kind;
  samples: Uint8Array[];
  /** tref entries: reference type → track ids. */
  tref?: Record<string, number[]>;
  /** Boxes added at the end of the trak (e.g. a trak-level meta). */
  extra?: Uint8Array[];
}

export const sampleEntry = (kind: Kind) => {
  if (kind === 'video') {
    return box(
      'avc1',
      zeros(6),
      be16(1),
      zeros(16),
      be16(64),
      be16(48),
      be32(0x480000),
      be32(0x480000),
      be32(0),
      be16(1),
      zeros(32),
      be16(0x18),
      be16(0xffff),
    );
  }
  if (kind === 'audio') {
    return box(
      'mp4a',
      zeros(6),
      be16(1),
      zeros(8),
      be16(2),
      be16(16),
      be16(0),
      be16(0),
      be32(44100 << 16),
    );
  }
  return box(
    'mebx',
    zeros(6),
    be16(1),
    box('keys', full('keyd', 0, 0, cc('mdta'), text('com.apple.quicktime.location.ISO6709'))),
  );
};

export const trak = (spec: TrackSpec, chunkOffset: number) => {
  const handler = { video: 'vide', audio: 'soun', metadata: 'meta' }[spec.kind];
  const header =
    spec.kind === 'video'
      ? full('vmhd', 0, 1, zeros(8))
      : spec.kind === 'audio'
        ? full('smhd', 0, 0, zeros(4))
        : full('nmhd', 0, 0);
  const sizes = spec.samples.map((sample) => be32(sample.length));
  const tref = spec.tref
    ? [box('tref', ...Object.entries(spec.tref).map(([type, ids]) => box(type, ...ids.map(be32))))]
    : [];
  return box(
    'trak',
    full(
      'tkhd',
      0,
      3,
      be32(0),
      be32(0),
      be32(spec.id),
      be32(0),
      be32(1000),
      zeros(8),
      be16(0),
      be16(0),
      be16(0),
      be16(0),
      UNITY,
      be32(64 << 16),
      be32(48 << 16),
    ),
    ...tref,
    box(
      'mdia',
      full('mdhd', 0, 0, be32(0), be32(0), be32(1000), be32(1000), be16(0x55c4), be16(0)),
      full('hdlr', 0, 0, be32(0), cc(handler), zeros(12), text('x\0')),
      box(
        'minf',
        header,
        box('dinf', full('dref', 0, 0, be32(1), full('url ', 0, 1))),
        box(
          'stbl',
          full('stsd', 0, 0, be32(1), sampleEntry(spec.kind)),
          full('stts', 0, 0, be32(1), be32(spec.samples.length), be32(1000)),
          full('stsc', 0, 0, be32(1), be32(1), be32(spec.samples.length), be32(1)),
          full('stsz', 0, 0, be32(0), be32(spec.samples.length), ...sizes),
          full('stco', 0, 0, be32(1), be32(chunkOffset)),
        ),
      ),
    ),
    ...(spec.extra ?? []),
  );
};

export type Part = Uint8Array | 'MOOV' | 'MDAT' | 'MDAT64';
export interface FileSpec {
  parts: Part[];
  tracks: TrackSpec[];
  /** Boxes at the end of moov (udta, meta). */
  moovExtra?: Uint8Array[];
}

/** Lays the file out twice: once to find where mdat's payload starts, then with real offsets. */
export const build = (spec: FileSpec): Uint8Array => {
  const chunks = spec.tracks.map((track) => cat(...track.samples));
  const moovWith = (base: number) => {
    let at = base;
    const traks = spec.tracks.map((track, i) => {
      const offset = at;
      at += chunks[i]!.length;
      return trak(track, offset);
    });
    return box(
      'moov',
      mvhd(Math.max(...spec.tracks.map((t) => t.id)) + 1),
      ...traks,
      ...(spec.moovExtra ?? []),
    );
  };
  const mdatBody = cat(...chunks);
  const render = (base: number) =>
    spec.parts.map((part) =>
      part === 'MOOV'
        ? moovWith(base)
        : part === 'MDAT'
          ? box('mdat', mdatBody)
          : part === 'MDAT64'
            ? large('mdat', mdatBody)
            : part,
    );
  // Where mdat's payload begins, whatever the chunk offsets (moov's length does not depend on them).
  const draft = render(0);
  let base = 0;
  for (let i = 0; i < spec.parts.length; i += 1) {
    const part = spec.parts[i];
    if (part === 'MDAT' || part === 'MDAT64') {
      base += part === 'MDAT' ? 8 : 16;
      break;
    }
    base += draft[i]!.length;
  }
  return cat(...render(base));
};

// ---- the metadata a phone writes -----------------------------------------------------------------

export const IPHONE_GPS = '+37.3349-122.0090+025.000/';
export const ANDROID_GPS = '+51.5007-000.1246/';
export const TRACK_GPS = '+48.8577+002.2950/';
export const DEVICE = 'iPhone 15 Pro';

export const xmpUuid = box(
  'uuid',
  Uint8Array.from([
    0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8, 0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac,
  ]),
  text(`<x:xmpmeta><exif:GPSLatitude>${IPHONE_GPS}</exif:GPSLatitude></x:xmpmeta>`),
);
export const quicktimeUdta = box(
  'udta',
  box('©xyz', be16(IPHONE_GPS.length), be16(0x15c7), text(IPHONE_GPS)),
  box('©mak', be16(5), be16(0), text('Apple')),
  box('©mod', be16(DEVICE.length), be16(0), text(DEVICE)),
);
export const mdtaMeta = full(
  'meta',
  0,
  0,
  full('hdlr', 0, 0, be32(0), cc('mdta'), zeros(12), text('\0')),
  full(
    'keys',
    0,
    0,
    be32(2),
    box('mdta', text('com.apple.quicktime.location.ISO6709')),
    box('mdta', text('com.apple.quicktime.model')),
  ),
  box(
    'ilst',
    box('\0\0\0\x01', box('data', be32(1), be32(0), text(IPHONE_GPS))),
    box('\0\0\0\x02', box('data', be32(1), be32(0), text(DEVICE))),
  ),
);
export const androidUdta = box(
  'udta',
  box('©xyz', be16(ANDROID_GPS.length), be16(0), text(ANDROID_GPS)),
  full(
    'loci',
    0,
    0,
    be16(0x15c7),
    text('Westminster\0'),
    Uint8Array.of(0),
    be32(0),
    be32(0),
    be32(0),
    text('Earth\0'),
    text('\0'),
  ),
);

export const video = (id: number, extra: Partial<TrackSpec> = {}): TrackSpec => ({
  id,
  kind: 'video',
  samples: [text('VIDEO-SAMPLE-ONE'), text('VIDEO-SAMPLE-TWO-LONGER')],
  ...extra,
});
export const audio = (id: number): TrackSpec => ({
  id,
  kind: 'audio',
  samples: [text('AUDIO-FRAME-A'), text('AUDIO-FRAME-B')],
});
export const mebx = (id: number): TrackSpec => ({
  id,
  kind: 'metadata',
  samples: [text(`LOCATION ${TRACK_GPS}`)],
  extra: [
    full('meta', 0, 0, full('hdlr', 0, 0, be32(0), cc('mdta'), zeros(12), text('\0')), box('ilst')),
  ],
});

export const iphone = (): FileSpec => ({
  parts: [box('ftyp', cc('qt  '), be32(0), cc('qt  ')), box('wide'), xmpUuid, 'MOOV', 'MDAT'],
  // The video track names the metadata track (cdsc) and the audio track (chap).
  tracks: [video(1, { tref: { cdsc: [3], chap: [2] } }), audio(2), mebx(3)],
  moovExtra: [quicktimeUdta, mdtaMeta],
});
export const android = (): FileSpec => ({
  parts: [box('ftyp', cc('isom'), be32(0x200), cc('isom'), cc('mp42')), 'MDAT', 'MOOV'],
  tracks: [video(1), audio(2)],
  moovExtra: [
    androidUdta,
    full(
      'meta',
      0,
      0,
      full('hdlr', 0, 0, be32(0), cc('mdir'), zeros(12), text('\0')),
      box('ilst', box('©too', box('data', be32(1), be32(0), text('Android 15')))),
    ),
  ],
});
export const m4a = (): FileSpec => ({
  parts: [box('ftyp', cc('M4A '), be32(0), cc('M4A '), cc('isom')), 'MOOV', 'MDAT'],
  tracks: [audio(1)],
  moovExtra: [
    box(
      'udta',
      full(
        'meta',
        0,
        0,
        full('hdlr', 0, 0, be32(0), cc('mdir'), zeros(12), text('\0')),
        box('ilst', box('©nam', box('data', be32(1), be32(0), text(`Voice at ${IPHONE_GPS}`)))),
      ),
    ),
  ],
});

// ---- HEIC stills (P-1482, GAP-MOD04-58) ---------------------------------------------------------

/** The image item's coded bytes (a stand-in: no decoder reads them in these tests). */
export const HEIC_IMAGE = text('HEVC-CODED-IMAGE-ITEM-0123456789');
/** An Exif item as phones write it: the TIFF header offset, then "Exif" with GPS and the device. */
export const heicExif = () => cat(be32(6), text('Exif\0\0MM\0*'), text(IPHONE_GPS), text(DEVICE));
export const heicXmp = () =>
  text(
    `<x:xmpmeta xmlns:x="adobe:ns:meta/"><exif:GPSLatitude>${ANDROID_GPS}</exif:GPSLatitude></x:xmpmeta>`,
  );

export interface HeicSpec {
  /** The XMP item's content type. */
  xmpType?: string;
  /** Where the Exif item's bytes are: in mdat (method 0) or in meta's idat (method 1). */
  exifIn?: 'mdat' | 'idat';
  /** mdat's header: 32-bit, 64-bit largesize, or size 0 (to the end of the file). */
  mdat?: 'plain' | 'large' | 'zero';
  /** Boxes added at the end of meta, or after mdat. */
  metaExtra?: Uint8Array[];
  after?: Uint8Array[];
}

const infe = (id: number, type: string, name: string, contentType?: string) =>
  full(
    'infe',
    2,
    0,
    be16(id),
    be16(0),
    cc(type),
    text(`${name}\0`),
    // A mime item: its content type, then an empty content encoding.
    ...(contentType === undefined ? [] : [text(`${contentType}\0`), text('\0')]),
  );

/**
 * A HEIC still: ftyp, meta (hdlr pict, pitm, iinf, iref, iprp, iloc v1 with 4-byte offsets and
 * lengths, idat when asked), then mdat with the image, the Exif and the XMP items. Laid out twice,
 * as {@link build}, to place the offsets.
 */
export const heic = (spec: HeicSpec = {}): Uint8Array => {
  const exif = heicExif();
  const xmp = heicXmp();
  const inIdat = spec.exifIn === 'idat';
  const mdatItems = inIdat ? [HEIC_IMAGE, xmp] : [HEIC_IMAGE, exif, xmp];
  const render = (payloadStart: number) => {
    let at = payloadStart;
    const place = (bytes: Uint8Array) => {
      const offset = at;
      at += bytes.length;
      return offset;
    };
    const imageAt = place(HEIC_IMAGE);
    const exifAt = inIdat ? 0 : place(exif);
    const xmpAt = place(xmp);
    const entry = (id: number, method: number, offset: number, length: number) =>
      cat(be16(id), be16(method), be16(0), be16(1), be32(offset), be32(length));
    const meta = full(
      'meta',
      0,
      0,
      full('hdlr', 0, 0, be32(0), cc('pict'), zeros(12), text('\0')),
      full('pitm', 0, 0, be16(1)),
      full(
        'iinf',
        0,
        0,
        be16(3),
        infe(1, 'hvc1', 'image'),
        infe(2, 'Exif', 'exif'),
        infe(3, 'mime', 'xmp', spec.xmpType ?? 'application/rdf+xml'),
      ),
      full(
        'iref',
        0,
        0,
        box('cdsc', be16(2), be16(1), be16(1)),
        box('cdsc', be16(3), be16(1), be16(1)),
      ),
      box(
        'iprp',
        box('ipco', full('ispe', 0, 0, be32(64), be32(48))),
        full('ipma', 0, 0, be32(1), be16(1), Uint8Array.of(1), Uint8Array.of(1)),
      ),
      full(
        'iloc',
        1,
        0,
        Uint8Array.of(0x44, 0x00),
        be16(3),
        entry(1, 0, imageAt, HEIC_IMAGE.length),
        entry(2, inIdat ? 1 : 0, exifAt, exif.length),
        entry(3, 0, xmpAt, xmp.length),
      ),
      ...(inIdat ? [box('idat', exif)] : []),
      ...(spec.metaExtra ?? []),
    );
    const ftyp = box('ftyp', cc('heic'), be32(0), cc('mif1'), cc('heic'));
    const payload = cat(...mdatItems);
    const mdat =
      spec.mdat === 'large'
        ? large('mdat', payload)
        : spec.mdat === 'zero'
          ? cat(be32(0), cc('mdat'), payload)
          : box('mdat', payload);
    const head = cat(ftyp, meta);
    return { head, mdat, header: spec.mdat === 'large' ? 16 : 8 };
  };
  const first = render(0);
  const second = render(first.head.length + first.header);
  return cat(second.head, second.mdat, ...(spec.after ?? []));
};
