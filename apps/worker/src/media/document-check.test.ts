import { describe, expect, test } from 'bun:test';
import { deflateRawSync, deflateSync } from 'node:zlib';
import { DOCX_MIME, documentProblem, docxProblem, PDF_MIME, pdfProblem } from './document-check';

// P-1055 (TRX-831; P-1052 M8, GAP-MOD04-43): documents are built here byte by byte, so each case
// shows exactly what is refused and what passes.

const enc = (text: string) => new TextEncoder().encode(text);
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

// ---- PDF ---------------------------------------------------------------------------------------

const pdf = (...body: (string | Uint8Array)[]) =>
  join(
    enc('%PDF-1.7\n'),
    ...body.map((part) => (typeof part === 'string' ? enc(part) : part)),
    enc('\ntrailer << /Root 1 0 R >>\n%%EOF\n'),
  );
const catalog = (extra = '') => `1 0 obj << /Type /Catalog /Pages 2 0 R ${extra} >> endobj\n`;
const flateStream = (dictionary: string, content: string) =>
  join(
    enc(`5 0 obj << ${dictionary} /Filter /FlateDecode >> stream\n`),
    deflateSync(enc(content)),
    enc('\nendstream endobj\n'),
  );

describe('PDF', () => {
  test('a plain document passes, with a compressed page and a binary stream that looks like names', () => {
    const page = flateStream('/Length 0', 'BT /F1 12 Tf (Hello) Tj ET');
    // Font bytes that happen to spell /JS and /AA: stream bodies other than object streams are not read.
    const font = join(
      enc('6 0 obj << /Length 8 >> stream\n'),
      enc('\x00/JS /AA\x00'),
      enc('\nendstream endobj\n'),
    );
    expect(pdfProblem(pdf(catalog(), page, font))).toBeNull();
  });

  test.each([
    ['/OpenAction 3 0 R', 'action'],
    ['/AA << /O 4 0 R >>', 'action'],
    ['/Names << /JavaScript 4 0 R >>', 'script'],
    ['/S /JS', 'script'],
    ['/AcroForm << /XFA 7 0 R >>', 'script'],
    ['/S /Launch', 'action'],
    ['/S /SubmitForm', 'action'],
    ['/S /GoToR', 'action'],
    ['/Names << /EmbeddedFiles 8 0 R >>', 'attachment'],
    ['/Type /EmbeddedFile', 'attachment'],
    ['/Subtype /RichMedia', 'attachment'],
  ])('%s is refused (%s)', (entry, problem) => {
    expect(pdfProblem(pdf(catalog(entry)))).toBe(problem as never);
  });

  test('an escaped name is decoded before it is read: /Java#53cript, /Open#41ction', () => {
    expect(pdfProblem(pdf(catalog('/Names << /Java#53cript 4 0 R >>')))).toBe('script');
    expect(pdfProblem(pdf(catalog('/Open#41ction 3 0 R')))).toBe('action');
  });

  test('a name that only starts like one is not refused: /JSON, /AAPL, /Launcher', () => {
    expect(pdfProblem(pdf(catalog('/Info << /JSON 1 /AAPL 2 /Launcher 3 >>')))).toBeNull();
  });

  test('an action hidden in a compressed object stream is found', () => {
    const objects = flateStream(
      '/Type /ObjStm /N 1 /First 4',
      '9 0 << /S /JavaScript /JS (app.alert(1)) >>',
    );
    expect(pdfProblem(pdf(catalog(), objects))).toBe('script');
  });

  test('an encrypted document is refused: it cannot be read through', () => {
    expect(pdfProblem(join(pdf(catalog()), enc('trailer << /Encrypt 9 0 R >>')))).toBe('encrypted');
  });

  test('an object stream with a filter the check cannot read is refused', () => {
    const objects = join(
      enc('5 0 obj << /Type /ObjStm /Filter /LZWDecode >> stream\n'),
      enc('anything'),
      enc('\nendstream endobj\n'),
    );
    expect(pdfProblem(pdf(catalog(), objects))).toBe('unreadable');
    const corrupt = join(
      enc('5 0 obj << /Type /ObjStm /Filter /FlateDecode >> stream\n'),
      enc('not deflate data'),
      enc('\nendstream endobj\n'),
    );
    expect(pdfProblem(pdf(catalog(), corrupt))).toBe('unreadable');
  });

  test('review of #1024: the word stream in a string or a comment starts nothing', () => {
    // (1) Before: `(mainstream)` and `%stream` hid the dictionary that followed them.
    expect(pdfProblem(pdf('1 0 obj << /Title (mainstream) /AA << /O 4 0 R >> >> endobj\n'))).toBe(
      'action',
    );
    expect(pdfProblem(pdf('%stream\n1 0 obj << /Type /Catalog /AA 5 0 R >> endobj\n'))).toBe(
      'action',
    );
    // A comment is read past whole: a parenthesis or the word stream in it opens nothing.
    expect(pdfProblem(pdf('%(unbalanced\n', catalog()))).toBeNull();
    expect(pdfProblem(pdf('% stream\n1 0 obj << /Type /Catalog /AA 5 0 R >> endobj\n'))).toBe(
      'action',
    );
    // A hex string, nested and escaped parentheses, are read past as strings.
    expect(
      pdfProblem(pdf('1 0 obj << /T <73747265616d> /U (a \\) (b) c) /S /JS >> endobj\n')),
    ).toBe('script');
  });

  test('review of #1024: a file attachment by /FileAttachment or by /EF alone is refused', () => {
    expect(
      pdfProblem(pdf('3 0 obj << /Type /Annot /Subtype /FileAttachment /FS 4 0 R >> endobj\n')),
    ).toBe('attachment');
    expect(
      pdfProblem(pdf('4 0 obj << /Type /Filespec /F (cv.exe) /EF << /F 5 0 R >> >> endobj\n')),
    ).toBe('attachment');
  });

  test('review of #1024: long names are found anywhere, a compressed body and a string included', () => {
    const hidden = flateStream('/Length 9', 'x');
    const disguised = join(
      enc('6 0 obj << /Length 40 >> stream\n'),
      enc('7 0 obj << /OpenAction 8 0 R >> endobj'),
      enc('\nendstream endobj\n'),
    );
    expect(pdfProblem(pdf(catalog(), hidden, disguised))).toBe('action');
    expect(pdfProblem(pdf(catalog('/Title (/JavaScript)')))).toBe('script');
  });

  test('review of #1024: an object a reader could reach by its offset inside a stream body is refused', () => {
    // A short name inside an object hidden in a raw stream body: refused as unreadable.
    const body = join(
      enc('6 0 obj << /Length 40 >> stream\n'),
      enc('9 0 obj << /AA << /O 4 0 R >> >> endobj'),
      enc('\nendstream endobj\n'),
    );
    expect(pdfProblem(pdf(catalog(), body))).toBe('unreadable');
    // And inside a string or a comment.
    expect(pdfProblem(pdf(catalog('/Title (9 0 obj)')))).toBe('unreadable');
  });

  test('a stream with no end, or a file that is not a PDF, is unreadable', () => {
    expect(pdfProblem(pdf(catalog(), '5 0 obj << /Length 3 >> stream\nabc'))).toBe('unreadable');
    expect(pdfProblem(enc('hello'))).toBe('unreadable');
  });
});

// ---- DOCX --------------------------------------------------------------------------------------

/** A ZIP with one local header per part and a central directory; deflated unless `stored`. */
const zip = (
  parts: Record<string, string>,
  options: { stored?: boolean; flags?: number; latin1?: boolean } = {},
) => {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(parts)) {
    const raw = options.latin1 ? new Uint8Array(Buffer.from(content, 'latin1')) : enc(content);
    const data = options.stored ? raw : new Uint8Array(deflateRawSync(raw));
    const method = options.stored ? 0 : 8;
    const nameBytes = enc(name);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(6, options.flags ?? 0, true);
    local.setUint16(8, method, true);
    local.setUint32(18, data.length, true);
    local.setUint32(22, raw.length, true);
    local.setUint16(26, nameBytes.length, true);
    locals.push(new Uint8Array(local.buffer), nameBytes, data);
    const central = new DataView(new ArrayBuffer(46));
    central.setUint32(0, 0x02014b50, true);
    central.setUint16(8, options.flags ?? 0, true);
    central.setUint16(10, method, true);
    central.setUint32(20, data.length, true);
    central.setUint32(24, raw.length, true);
    central.setUint16(28, nameBytes.length, true);
    central.setUint32(42, offset, true);
    centrals.push(new Uint8Array(central.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = join(...centrals);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, Object.keys(parts).length, true);
  end.setUint16(10, Object.keys(parts).length, true);
  end.setUint32(12, directory.length, true);
  end.setUint32(16, offset, true);
  return join(...locals, directory, new Uint8Array(end.buffer));
};

const TYPES = `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels = (...items: string[]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
const docx = (extra: Record<string, string> = {}, documentRels = rels()) =>
  zip({
    '[Content_Types].xml': TYPES,
    '_rels/.rels': rels(
      `<Relationship Id="r1" Type="${R}/officeDocument" Target="word/document.xml"/>`,
    ),
    'word/document.xml': '<w:document><w:body><w:p/></w:body></w:document>',
    'word/_rels/document.xml.rels': documentRels,
    'docProps/core.xml': '<cp:coreProperties/>',
    ...extra,
  });

describe('DOCX', () => {
  test('a plain document passes, deflated or stored; a hyperlink to the web is allowed', () => {
    expect(docxProblem(docx())).toBeNull();
    const link = rels(
      `<Relationship Id="r2" Type="${R}/hyperlink" Target="https://example.test/me" TargetMode="External"/>`,
    );
    expect(docxProblem(docx({}, link))).toBeNull();
    expect(
      docxProblem(
        zip(
          {
            '[Content_Types].xml': TYPES,
            'word/document.xml': '<w:document/>',
          },
          { stored: true },
        ),
      ),
    ).toBeNull();
  });

  test('macros and embedded objects are refused, by part name', () => {
    for (const part of [
      'word/vbaProject.bin',
      'word/vbaData.xml',
      'word/activeX/activeX1.xml',
      'word/embeddings/oleObject1.bin',
      'word/embeddings/Microsoft_Excel_Worksheet.xlsx',
    ]) {
      expect(docxProblem(docx({ [part]: 'x' }))).toBe('macro');
    }
  });

  test('a macro-enabled content type is refused', () => {
    const types = TYPES.replace(
      'document.main+xml',
      'document.main+xml"/><Override PartName="/word/vba.bin" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml',
    );
    expect(docxProblem(docx({ '[Content_Types].xml': types }))).toBe('macro');
  });

  test('a remote template, a remote frame or any other outside link but a hyperlink is refused', () => {
    const remote = (type: string) =>
      rels(
        `<Relationship Id="r9" Type="${R}/${type}" Target="https://attacker.test/t.dotm" TargetMode="External"/>`,
      );
    expect(docxProblem(docx({}, remote('attachedTemplate')))).toBe('external_content');
    expect(docxProblem(docx({}, remote('frame')))).toBe('external_content');
    expect(docxProblem(docx({}, remote('image')))).toBe('external_content');
    // Attribute order does not matter.
    expect(
      docxProblem(
        docx(
          {},
          rels(
            `<Relationship TargetMode="External" Target="\\\\\\\\host\\\\share\\\\t.dotx" Id="r9" Type="${R}/attachedTemplate"/>`,
          ),
        ),
      ),
    ).toBe('external_content');
  });

  test('review of #1024: a remote template is refused however its XML is written', () => {
    const forms = [
      // (3) single quotes
      `<Relationship Id='r9' Type='${R}/attachedTemplate' Target='https://attacker.test/t.dotm' TargetMode='External'/>`,
      // (4) spaces around =
      `<Relationship Id = "r9" Type = "${R}/attachedTemplate" Target = "https://a.test/t" TargetMode = "External"/>`,
      // (5) a prefixed element
      `<pr:Relationship xmlns:pr="x" Id="r9" Type="${R}/attachedTemplate" Target="https://a.test/t" TargetMode="External"/>`,
      // (6) character references in the type and the mode
      `<Relationship Id="r9" Type="${R.replace(/\//g, '&#47;')}&#47;attachedTemplate" Target="https://a.test/t" TargetMode="&#69;xternal"/>`,
      `<Relationship Id="r9" Type="${R}/attached&#x54;emplate" Target="x" TargetMode="External"/>`,
    ];
    for (const form of forms) {
      expect({ form, problem: docxProblem(docx({}, rels(form))) }).toEqual({
        form,
        problem: 'external_content',
      });
    }
    // A hyperlink written with a prefix and single quotes is still only a hyperlink: it passes.
    expect(
      docxProblem(
        docx(
          {},
          rels(
            `<x:Relationship Id='r2' Type='${R}/hyperlink' Target='https://a.test' TargetMode='External'/>`,
          ),
        ),
      ),
    ).toBeNull();
    // A mode the parser cannot read (unquoted) still fails closed: every External must be read.
    expect(
      docxProblem(
        docx(
          {},
          rels(`<Relationship Id="r3" Type="${R}/hyperlink" Target="x" TargetMode=External/>`),
        ),
      ),
    ).toBe('external_content');
    // An external image by a prefixed element and single quotes.
    expect(
      docxProblem(
        docx(
          {},
          rels(
            `<x:Relationship Id='r3' Type='${R}/image' Target='https://a.test/p.png' TargetMode='External'/>`,
          ),
        ),
      ),
    ).toBe('external_content');
  });

  test('review of #1024: a part in UTF-16 is read as such', () => {
    const utf16 = (text: string) =>
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]).toString('latin1');
    const remote = rels(
      `<Relationship Id="r9" Type="${R}/attachedTemplate" Target="https://a.test/t" TargetMode="External"/>`,
    );
    const archive = zip(
      {
        '[Content_Types].xml': TYPES,
        'word/document.xml': '<w:document/>',
        'word/_rels/settings.xml.rels': utf16(remote),
      },
      { stored: true, latin1: true },
    );
    expect(docxProblem(archive)).toBe('external_content');
  });

  test('review of #1024: field codes that fetch or run are refused, split across runs or simple', () => {
    const body = (fields: string) =>
      docx({
        'word/document.xml': `<w:document><w:body><w:p>${fields}</w:p></w:body></w:document>`,
      });
    const complex = (...parts: string[]) =>
      `<w:r><w:fldChar w:fldCharType="begin"/></w:r>${parts
        .map((part) => `<w:r><w:instrText xml:space="preserve">${part}</w:instrText></w:r>`)
        .join('')}<w:r><w:fldChar w:fldCharType="end"/></w:r>`;
    expect(docxProblem(body(complex(' DDEAUTO c:\\windows\\cmd "/c calc" ')))).toBe(
      'external_content',
    );
    expect(docxProblem(body(complex(' DD', 'EAUTO x y ')))).toBe('external_content');
    expect(docxProblem(body(complex(' includepicture "https://a.test/p.png" \\d ')))).toBe(
      'external_content',
    );
    expect(
      docxProblem(body('<w:fldSimple w:instr=" INCLUDETEXT &quot;\\\\host\\x.docx&quot; "/>')),
    ).toBe('external_content');
    expect(docxProblem(body(`<a:instrText>LINK Excel.Sheet "x"</a:instrText>`))).toBe(
      'external_content',
    );
    // In a footer too.
    expect(
      docxProblem(docx({ 'word/footer1.xml': `<w:ftr>${complex(' DDE app topic ')}</w:ftr>` })),
    ).toBe('external_content');
    // Ordinary fields pass, and so does the word in the text.
    expect(docxProblem(body(complex(' PAGE ', ' \\* MERGEFORMAT ')))).toBeNull();
    expect(docxProblem(body('<w:r><w:t>Import and link the DDE report</w:t></w:r>'))).toBeNull();
  });

  test('an embedded document pulled in by altChunk or an OLE relationship inside the package is refused', () => {
    const inside = (type: string) =>
      rels(`<Relationship Id="r9" Type="${R}/${type}" Target="afchunk.mht"/>`);
    expect(docxProblem(docx({}, inside('aFChunk')))).toBe('macro');
    expect(docxProblem(docx({}, inside('oleObject')))).toBe('macro');
  });

  test('any zip that is not a Word package, an encrypted entry, or a broken archive is refused', () => {
    expect(docxProblem(zip({ 'readme.txt': 'hello' }))).toBe('unreadable');
    expect(docxProblem(docx({}, rels()).subarray(0, 40))).toBe('unreadable');
    expect(
      docxProblem(
        zip({ '[Content_Types].xml': TYPES, 'word/document.xml': '<w:document/>' }, { flags: 1 }),
      ),
    ).toBe('encrypted');
    expect(docxProblem(docx({ '../escape.xml': 'x' }))).toBe('unreadable');
  });
});

describe('documentProblem', () => {
  test('reads PDF and DOCX by their declared type; other types have nothing to run', () => {
    expect(documentProblem(PDF_MIME, pdf(catalog('/OpenAction 3 0 R')))).toBe('action');
    expect(documentProblem(DOCX_MIME, docx({ 'word/vbaProject.bin': 'x' }))).toBe('macro');
    expect(documentProblem('image/jpeg', enc('/JS'))).toBeNull();
  });
});
