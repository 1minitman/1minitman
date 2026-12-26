import { inflateRawSync, inflateSync } from 'node:zlib';

/*
 * P-1055 (TRX-831; P-1052 M8, GAP-MOD04-43): the active-content check of an uploaded document.
 * A PDF or a DOCX a person will open must carry nothing that runs, fetches or embeds: no script,
 * no action on open, no attached file, no macro, no remote template. There is no document
 * sanitiser in the repository, so this disarms by refusal: a document with any of these is
 * refused, and so is one the check cannot read through (encrypted, an unknown stream filter,
 * ZIP64, a part over the caps). It does not remove metadata (a PDF's Info and XMP, a DOCX's
 * docProps): that half of GAP-MOD04-43 stays open (coordinator, 26 Dec 2026).
 *
 * Linear scans of bounded input only: every regular expression below is a plain alternation or a
 * negated character class, so none can backtrack.
 */

/** Why a document was refused; null when it passes. */
export type DocumentProblem =
  | 'unreadable'
  | 'encrypted'
  | 'too_large'
  | 'script'
  | 'action'
  | 'attachment'
  | 'macro'
  | 'external_content';

export const PDF_MIME = 'application/pdf';
export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** At most this much is inflated from one document (all its streams or parts together). */
export const INFLATE_CAP_BYTES = 64 * 1024 * 1024;
/** At most this many streams (PDF) or entries (DOCX) are read. */
export const PART_CAP = 10_000;

/** The check for a declared type: PDF and DOCX are read; any other type has nothing to run. */
export const documentProblem = (mimeType: string, bytes: Uint8Array): DocumentProblem | null => {
  if (mimeType === PDF_MIME) return pdfProblem(bytes);
  if (mimeType === DOCX_MIME) return docxProblem(bytes);
  return null;
};

// ---- PDF ---------------------------------------------------------------------------------------

/** Names that run code, act on open or on a click, fetch, submit or embed. */
const PDF_NAMES: Readonly<Record<string, DocumentProblem>> = {
  JavaScript: 'script',
  JS: 'script',
  XFA: 'script',
  OpenAction: 'action',
  AA: 'action',
  Launch: 'action',
  SubmitForm: 'action',
  ImportData: 'action',
  GoToR: 'action',
  GoToE: 'action',
  Sound: 'action',
  Movie: 'action',
  RichMedia: 'attachment',
  EmbeddedFile: 'attachment',
  EmbeddedFiles: 'attachment',
  Encrypt: 'encrypted',
};
/** A PDF name (after `#xx` escapes are decoded): a solidus, then regular characters. */
const NAME = /\/([A-Za-z0-9]+)/g;
const latin1 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1');
/** `/Java#53cript` is `/JavaScript`: escapes are decoded before names are read. */
const decodeNames = (text: string) =>
  text.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

const namesProblem = (text: string): DocumentProblem | null => {
  for (const match of decodeNames(text).matchAll(NAME)) {
    const problem = PDF_NAMES[match[1]!];
    if (problem) return problem;
  }
  return null;
};

/** The filters a stream dictionary names, in order (`/Filter /A` or `/Filter [/A /B]`). */
const filtersOf = (dictionary: string): string[] | null => {
  const at = dictionary.indexOf('/Filter');
  if (at === -1) return [];
  const rest = dictionary.slice(at + '/Filter'.length).trimStart();
  if (rest.startsWith('[')) {
    const end = rest.indexOf(']');
    if (end === -1) return null;
    return [...rest.slice(1, end).matchAll(NAME)].map((m) => m[1]!);
  }
  const single = /^\/([A-Za-z0-9]+)/.exec(rest);
  return single ? [single[1]!] : null;
};

/** `/Type /ObjStm`: a stream that holds objects (dictionaries), read as the document's text is. */
const isObjectStream = (dictionary: string) => /\/Type\s*\/ObjStm(?![A-Za-z0-9])/.test(dictionary);

export const pdfProblem = (bytes: Uint8Array): DocumentProblem | null => {
  const text = latin1(bytes);
  if (!text.startsWith('%PDF-')) return 'unreadable';
  // Dictionaries live outside streams, or inside object streams. Every other stream body (page
  // drawing, fonts, images, cross-reference data) is not read: it cannot carry an action, and its
  // binary bytes would match a name by chance.
  const outside: string[] = [];
  let inflated = 0;
  let streams = 0;
  let from = 0;
  let copied = 0;
  for (;;) {
    const keyword = text.indexOf('stream', from);
    if (keyword === -1) break;
    // `endstream` ends a stream; it starts none.
    if (keyword >= 3 && text.startsWith('end', keyword - 3)) {
      from = keyword + 6;
      continue;
    }
    streams += 1;
    if (streams > PART_CAP) return 'too_large';
    let start = keyword + 6;
    if (text[start] === '\r') start += 1;
    if (text[start] === '\n') start += 1;
    const end = text.indexOf('endstream', start);
    if (end === -1) return 'unreadable';
    outside.push(text.slice(copied, keyword));
    copied = end + 9;
    from = end + 9;
    const objectAt = text.lastIndexOf(' obj', keyword);
    const dictionary = decodeNames(text.slice(objectAt === -1 ? 0 : objectAt, keyword));
    if (!isObjectStream(dictionary)) continue;
    const filters = filtersOf(dictionary);
    if (filters === null) return 'unreadable';
    let data: string;
    if (filters.length === 0) data = text.slice(start, end);
    else if (filters.length === 1 && filters[0] === 'FlateDecode') {
      try {
        const out = inflateSync(bytes.subarray(start, end), {
          maxOutputLength: Math.max(1, INFLATE_CAP_BYTES - inflated),
        });
        inflated += out.length;
        data = out.toString('latin1');
      } catch {
        return inflated >= INFLATE_CAP_BYTES ? 'too_large' : 'unreadable';
      }
    } else {
      // An object stream this check cannot read through is refused (fail closed).
      return 'unreadable';
    }
    const inner = namesProblem(data);
    if (inner) return inner;
  }
  outside.push(text.slice(copied));
  return namesProblem(outside.join('\n'));
};

// ---- DOCX --------------------------------------------------------------------------------------

/** Parts that are code or embedded objects, wherever they sit in the package. */
const FORBIDDEN_PART =
  /(?:^|\/)(?:vbaproject\.bin|vbadata\.xml|activex\d*\.(?:xml|bin)|oleobject\d*\.bin)$|(?:^|\/)(?:activex|embeddings)\//;
/** Relationship types that load code, embedded objects or other documents. */
const FORBIDDEN_RELATIONSHIP =
  /\/(?:vbaProject|oleObject|package|aFChunk|activeX|control|attachedTemplate|subDocument|frame|externalLinkPath)$/;
const HYPERLINK = /\/hyperlink$/;
const RELATIONSHIP = /<Relationship\b[^>]*>/g;
const ATTRIBUTE = /\b(Type|TargetMode)="([^"]*)"/g;

interface Entry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  localOffset: number;
}

const u16 = (b: Uint8Array, at: number) => b[at]! | (b[at + 1]! << 8);
const u32 = (b: Uint8Array, at: number) => (u16(b, at) | (u16(b, at + 2) << 16)) >>> 0;

/** The central directory, or a problem when it cannot be read within the caps. */
const centralDirectory = (b: Uint8Array): Entry[] | DocumentProblem => {
  // End of central directory: its signature within the last 64 KiB plus its own 22 bytes.
  let eocd = -1;
  for (let at = b.length - 22; at >= Math.max(0, b.length - 65_557); at -= 1) {
    if (u32(b, at) === 0x06054b50) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) return 'unreadable';
  const count = u16(b, eocd + 10);
  const offset = u32(b, eocd + 16);
  // ZIP64 (and multi-disk) archives are not read.
  if (count === 0xffff || offset === 0xffffffff || u16(b, eocd + 4) !== 0) return 'unreadable';
  if (count > PART_CAP) return 'too_large';
  const entries: Entry[] = [];
  let at = offset;
  for (let i = 0; i < count; i += 1) {
    if (at + 46 > b.length || u32(b, at) !== 0x02014b50) return 'unreadable';
    const nameLength = u16(b, at + 28);
    const entry: Entry = {
      flags: u16(b, at + 8),
      method: u16(b, at + 10),
      compressedSize: u32(b, at + 20),
      size: u32(b, at + 24),
      localOffset: u32(b, at + 42),
      name: Buffer.from(b.subarray(at + 46, at + 46 + nameLength)).toString('utf8'),
    };
    if (entry.compressedSize === 0xffffffff || entry.size === 0xffffffff) return 'unreadable';
    entries.push(entry);
    at += 46 + nameLength + u16(b, at + 30) + u16(b, at + 32);
  }
  return entries;
};

/** One part's bytes, inflated within the cap. */
const partOf = (b: Uint8Array, entry: Entry, cap: number): Buffer | DocumentProblem => {
  const at = entry.localOffset;
  if (at + 30 > b.length || u32(b, at) !== 0x04034b50) return 'unreadable';
  const start = at + 30 + u16(b, at + 26) + u16(b, at + 28);
  const data = b.subarray(start, start + entry.compressedSize);
  if (data.length !== entry.compressedSize) return 'unreadable';
  if (entry.size > cap) return 'too_large';
  if (entry.method === 0) return Buffer.from(data);
  try {
    return inflateRawSync(data, { maxOutputLength: Math.max(1, cap) });
  } catch {
    return 'unreadable';
  }
};

export const docxProblem = (bytes: Uint8Array): DocumentProblem | null => {
  const entries = centralDirectory(bytes);
  if (typeof entries === 'string') return entries;
  let total = 0;
  for (const entry of entries) {
    // Bit 0: the entry is encrypted; only stored (0) and deflated (8) entries are read.
    if (entry.flags & 1) return 'encrypted';
    if (entry.method !== 0 && entry.method !== 8) return 'unreadable';
    total += entry.size;
    if (total > INFLATE_CAP_BYTES) return 'too_large';
    const name = entry.name.toLowerCase();
    if (name.startsWith('/') || name.split('/').includes('..')) return 'unreadable';
    if (FORBIDDEN_PART.test(name)) return 'macro';
  }
  const byName = new Map(entries.map((entry) => [entry.name, entry]));
  const types = byName.get('[Content_Types].xml');
  if (!types || !byName.has('word/document.xml')) return 'unreadable';
  let budget = INFLATE_CAP_BYTES;
  const read = (entry: Entry): string | DocumentProblem => {
    const part = partOf(bytes, entry, budget);
    if (typeof part === 'string') return part;
    budget -= part.length;
    return part.toString('utf8');
  };
  const contentTypes = read(types);
  if (contentTypes === 'unreadable' || contentTypes === 'too_large') return contentTypes;
  const lowered = contentTypes.toLowerCase();
  if (
    ['macroenabled', 'vbaproject', 'activex', 'oleobject'].some((word) => lowered.includes(word))
  ) {
    return 'macro';
  }
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.rels')) continue;
    const rels = read(entry);
    if (rels === 'unreadable' || rels === 'too_large') return rels;
    for (const tag of rels.matchAll(RELATIONSHIP)) {
      let type = '';
      let external = false;
      for (const attribute of tag[0].matchAll(ATTRIBUTE)) {
        if (attribute[1] === 'Type') type = attribute[2]!;
        else external = attribute[2] === 'External';
      }
      if (FORBIDDEN_RELATIONSHIP.test(type)) return external ? 'external_content' : 'macro';
      // Outside the package only a hyperlink may point (it is opened by a click, not loaded).
      if (external && !HYPERLINK.test(type)) return 'external_content';
    }
  }
  return null;
};
