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

/**
 * Names of three letters or more that run code, act on open or on a click, fetch, submit or
 * embed. They are searched in the whole file, stream bodies and strings included: a reader may
 * reach any byte by an offset, and random bytes spell a name this long with negligible odds.
 */
const LONG_NAMES: Readonly<Record<string, DocumentProblem>> = {
  JavaScript: 'script',
  XFA: 'script',
  OpenAction: 'action',
  Launch: 'action',
  SubmitForm: 'action',
  ImportData: 'action',
  GoToR: 'action',
  GoToE: 'action',
  Sound: 'action',
  Movie: 'action',
  Rendition: 'action',
  RichMedia: 'attachment',
  EmbeddedFile: 'attachment',
  EmbeddedFiles: 'attachment',
  FileAttachment: 'attachment',
  Encrypt: 'encrypted',
};
/**
 * Two-letter names: read only where they are PDF syntax (outside strings, comments and stream
 * bodies, and inside object streams), as random bytes spell them too often. Each needs a long
 * name above to do harm (`/JS` a `/JavaScript` action, `/EF` an embedded file), except `/AA`.
 */
const SHORT_NAMES: Readonly<Record<string, DocumentProblem>> = {
  JS: 'script',
  AA: 'action',
  EF: 'attachment',
};
/** A PDF name (after `#xx` escapes are decoded): a solidus, then regular characters. */
const NAME = /\/([A-Za-z0-9]+)/g;
const latin1 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('latin1');
/** `/Java#53cript` is `/JavaScript`: escapes are decoded before names are read. */
const decodeNames = (text: string) =>
  text.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

const namesProblem = (
  text: string,
  table: Readonly<Record<string, DocumentProblem>>,
): DocumentProblem | null => {
  for (const match of decodeNames(text).matchAll(NAME)) {
    const problem = table[match[1]!];
    if (problem) return problem;
  }
  return null;
};
const ALL_NAMES = { ...LONG_NAMES, ...SHORT_NAMES };

/** The filters a stream dictionary names, in order (`/Filter /A` or `/Filter [/A /B]`). */
const filtersOf = (dictionary: string): string[] | null => {
  const at = dictionary.lastIndexOf('/Filter');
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

const WHITE = new Set([' ', '\t', '\r', '\n', '\f', '\0']);
const isDigit = (ch: string | undefined) => ch !== undefined && ch >= '0' && ch <= '9';

/**
 * How many object headers (`<number> <number> obj`) the text holds, by a linear scan (no regular
 * expression, so no backtracking on long digit runs).
 */
const objectHeaders = (text: string): number => {
  let count = 0;
  for (let at = text.indexOf('obj'); at !== -1; at = text.indexOf('obj', at + 3)) {
    const after = text[at + 3];
    if (after !== undefined && /[A-Za-z0-9]/.test(after)) continue;
    let i = at - 1;
    if (!WHITE.has(text[i] ?? '')) continue;
    while (WHITE.has(text[i] ?? '')) i -= 1;
    if (!isDigit(text[i])) continue;
    while (isDigit(text[i])) i -= 1;
    if (!WHITE.has(text[i] ?? '')) continue;
    while (WHITE.has(text[i] ?? '')) i -= 1;
    if (!isDigit(text[i])) continue;
    count += 1;
  }
  return count;
};

export const pdfProblem = (bytes: Uint8Array): DocumentProblem | null => {
  const text = latin1(bytes);
  if (!text.startsWith('%PDF-')) return 'unreadable';
  // Long names anywhere in the file (review of #1024: a reader can reach any byte by its offset).
  const anywhere = namesProblem(text, LONG_NAMES);
  if (anywhere) return anywhere;
  // The document's syntax, read token by token: comments, literal and hex strings, and stream
  // bodies are set aside, so a word inside one of them (`(mainstream)`, `%stream`) starts nothing.
  const syntax: string[] = [];
  let segment = 0;
  let inflated = 0;
  let streams = 0;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i]!;
    if (ch === '%') {
      syntax.push(text.slice(segment, i));
      while (i < n && text[i] !== '\r' && text[i] !== '\n') i += 1;
      segment = i;
      continue;
    }
    if (ch === '(') {
      syntax.push(text.slice(segment, i));
      let depth = 0;
      for (; i < n; i += 1) {
        const c = text[i];
        if (c === '\\') i += 1;
        else if (c === '(') depth += 1;
        else if (c === ')' && --depth === 0) break;
      }
      if (i >= n) return 'unreadable';
      i += 1;
      segment = i;
      continue;
    }
    // A dictionary's `<<` is one token; a lone `<` starts a hex string.
    if (ch === '<' && text[i + 1] === '<') {
      i += 2;
      continue;
    }
    if (ch === '<') {
      syntax.push(text.slice(segment, i));
      const close = text.indexOf('>', i);
      if (close === -1) return 'unreadable';
      i = close + 1;
      segment = i;
      continue;
    }
    if (
      ch === 's' &&
      text.startsWith('stream', i) &&
      (i === 0 || WHITE.has(text[i - 1]!) || text[i - 1] === '>') &&
      (text[i + 6] === '\r' || text[i + 6] === '\n')
    ) {
      streams += 1;
      if (streams > PART_CAP) return 'too_large';
      let start = i + 6;
      if (text[start] === '\r') start += 1;
      if (text[start] === '\n') start += 1;
      const end = text.indexOf('endstream', start);
      if (end === -1) return 'unreadable';
      syntax.push(text.slice(segment, i));
      const objectAt = text.lastIndexOf('obj', i);
      const dictionary = decodeNames(text.slice(objectAt === -1 ? 0 : objectAt, i));
      i = end + 9;
      segment = i;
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
      const inner = namesProblem(data, ALL_NAMES);
      if (inner) return inner;
      continue;
    }
    i += 1;
  }
  syntax.push(text.slice(segment));
  const visible = syntax.join(' ');
  // An object the scan did not read as syntax (inside a stream body, a string or a comment) can
  // still be reached by its offset: a document with one is refused.
  if (objectHeaders(text) !== objectHeaders(visible)) return 'unreadable';
  return namesProblem(visible, ALL_NAMES);
};

// ---- DOCX --------------------------------------------------------------------------------------

/** Parts that are code or embedded objects, wherever they sit in the package. */
const FORBIDDEN_PART =
  /(?:^|\/)(?:vbaproject\.bin|vbadata\.xml|activex\d*\.(?:xml|bin)|oleobject\d*\.bin)$|(?:^|\/)(?:activex|embeddings)\//;
/**
 * Relationship type words that load code, embedded objects or other documents. They are refused
 * wherever they appear in a decoded `.rels` part, however the XML is written (review of #1024).
 */
const FORBIDDEN_RELATIONSHIP_WORDS = [
  'vbaproject',
  'oleobject',
  '/package',
  'afchunk',
  'activex',
  '/control',
  'attachedtemplate',
  'subdocument',
  '/frame',
  'externallinkpath',
];
/** Word field instructions that fetch, include or run something outside the document. */
const FORBIDDEN_FIELDS = ['DDE', 'DDEAUTO', 'INCLUDEPICTURE', 'INCLUDETEXT', 'LINK', 'IMPORT'];
/** An element, any prefix (`<Relationship`, `<pr:Relationship`), with its attributes. */
const elements = (name: string) => new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${name}\\b([^>]*)>`, 'g');
/** One attribute, either quote, spaces allowed around `=`. */
const ATTRIBUTE = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const attributes = (text: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of text.matchAll(ATTRIBUTE)) {
    const local = m[1]!.slice(m[1]!.lastIndexOf(':') + 1);
    out[local] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return out;
};

/** XML character and entity references decoded (`&#47;`, `&#x2F;`, `&amp;` …). */
const decodeEntities = (text: string) =>
  text.replace(/&(#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6}|amp|lt|gt|quot|apos);/g, (_, ref: string) => {
    if (ref === 'amp') return '&';
    if (ref === 'lt') return '<';
    if (ref === 'gt') return '>';
    if (ref === 'quot') return '"';
    if (ref === 'apos') return "'";
    const code = ref.startsWith('#x') ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });

/** A part's text: UTF-16 by its byte-order mark, else UTF-8. */
const xmlText = (part: Buffer): string => {
  if (part[0] === 0xff && part[1] === 0xfe) return part.subarray(2).toString('utf16le');
  if (part[0] === 0xfe && part[1] === 0xff) {
    const swapped = Buffer.from(part.subarray(2));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return part.toString('utf8');
};

/** Whether `word` occurs in `text` not followed by a letter or digit. */
const hasWord = (text: string, word: string) => {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!/[a-z0-9]/.test(text[at + word.length] ?? '')) return true;
  }
  return false;
};

/**
 * Whether `word` ends an attribute value in `text` (spaces allowed before the closing quote): a
 * relationship type's last segment (`…/relationships/frame"`), never a namespace's middle one
 * (`…/package/2006/…`).
 */
const endsValue = (text: string, word: string) => {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    let next = at + word.length;
    while (text[next] === ' ') next += 1;
    if (text[next] === '"' || text[next] === "'") return true;
  }
  return false;
};

/** The instructions of every field in a part, one string per field (split runs joined). */
const fieldInstructions = (xml: string): string[] => {
  const done: string[] = [];
  const open: string[] = [];
  const token = /<(?:[A-Za-z0-9_.-]+:)?(fldChar|instrText|fldSimple)\b([^>]*)>([^<]*)/g;
  for (const m of xml.matchAll(token)) {
    const kind = m[1]!;
    const attrs = attributes(m[2]!);
    if (kind === 'fldSimple') done.push(attrs['instr'] ?? '');
    else if (kind === 'instrText') {
      if (open.length === 0) open.push('');
      open[open.length - 1] += decodeEntities(m[3] ?? '');
    } else if (attrs['fldCharType'] === 'begin') open.push('');
    else if (attrs['fldCharType'] === 'end' && open.length > 0) done.push(open.pop()!);
  }
  return [...done, ...open];
};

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
    const lowerName = entry.name.toLowerCase();
    const isRels = lowerName.endsWith('.rels');
    const isWordXml = lowerName.startsWith('word/') && lowerName.endsWith('.xml');
    if (!isRels && !isWordXml) continue;
    const part = partOf(bytes, entry, budget);
    if (typeof part === 'string') return part;
    budget -= part.length;
    const raw = xmlText(part);
    if (isRels) {
      const decoded = decodeEntities(raw).toLowerCase();
      const forbidden = FORBIDDEN_RELATIONSHIP_WORDS.some((word) =>
        word.startsWith('/') ? endsValue(decoded, word) : hasWord(decoded, word),
      );
      if (forbidden) return hasWord(decoded, 'external') ? 'external_content' : 'macro';
      // Outside the package only a hyperlink may point (it is opened by a click, not loaded).
      let externalLinks = 0;
      for (const element of raw.matchAll(elements('Relationship'))) {
        const attrs = attributes(element[1]!);
        if ((attrs['TargetMode'] ?? '').trim() !== 'External') continue;
        if (!/\/hyperlink$/.test((attrs['Type'] ?? '').trim())) return 'external_content';
        externalLinks += 1;
      }
      // Fail closed: every `External` in the part must be one of the hyperlinks read above.
      let mentions = 0;
      for (
        let at = decoded.indexOf('external');
        at !== -1;
        at = decoded.indexOf('external', at + 1)
      ) {
        mentions += 1;
      }
      if (mentions !== externalLinks) return 'external_content';
    } else {
      for (const instruction of fieldInstructions(raw)) {
        const upper = ` ${instruction.toUpperCase()} `;
        if (
          FORBIDDEN_FIELDS.some((field) => new RegExp(`[^A-Z0-9]${field}[^A-Z0-9]`).test(upper))
        ) {
          return 'external_content';
        }
      }
    }
  }
  return null;
};
