import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  downloads,
  partOf,
  problemsOf,
  measuredWith,
  otherNode,
  parseSizes,
  reportOf,
  transferSize,
  universalLines,
  zipEntries,
} from './check-app-size.mjs';

const MB = 1_000_000;
const BUDGET = { abis: ['arm64-v8a', 'armeabi-v7a'], downloadMb: 30 };

/** A zip archive made here, so the reader is tested against the format and not against itself. */
function zip(files, { comment = '' } = {}) {
  const locals = [];
  const directory = [];
  let offset = 0;
  for (const { name, bytes, deflate = false, extra = 0 } of files) {
    const packed = deflate ? deflateRawSync(bytes) : bytes;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(Buffer.byteLength(name), 26);
    // An APK pads the local header so that stored libraries start on a page boundary.
    local.writeUInt16LE(extra, 28);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(deflate ? 8 : 0, 10);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(bytes.length, 24);
    entry.writeUInt16LE(Buffer.byteLength(name), 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, Buffer.from(name), Buffer.alloc(extra), packed);
    directory.push(entry, Buffer.from(name));
    offset += 30 + Buffer.byteLength(name) + extra + packed.length;
  }
  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directoryBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(Buffer.byteLength(comment), 20);
  return Buffer.concat([...locals, directoryBytes, end, Buffer.from(comment)]);
}

test('reads stored and deflated files, padded headers and a trailing comment', () => {
  const text = Buffer.from('member '.repeat(500));
  const library = randomBytes(4096);
  const archive = zip(
    [
      { name: 'assets/index.android.bundle', bytes: text, deflate: true },
      { name: 'lib/arm64-v8a/libapp.so', bytes: library, extra: 3 },
      { name: 'res/', bytes: Buffer.alloc(0) },
    ],
    { comment: 'signed' },
  );
  const entries = zipEntries(archive);

  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['assets/index.android.bundle', 'lib/arm64-v8a/libapp.so'],
  );
  assert.deepEqual(entries[0].read(), text);
  assert.deepEqual(entries[1].read(), library);
});

test('a file that is not a zip, and a compression it cannot read, are errors', () => {
  assert.throws(() => zipEntries(Buffer.from('<!doctype html>'.repeat(10))), /not a zip archive/);

  const archive = zip([{ name: 'classes.dex', bytes: Buffer.from('dex') }]);
  // Method 12 (bzip2) in the directory entry.
  archive.writeUInt16LE(12, archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
  assert.throws(() => zipEntries(archive)[0].read(), /compression method 12/);
});

test('an archive that keeps its file count or directory place in a zip64 record is refused', () => {
  const files = [{ name: 'classes.dex', bytes: Buffer.from('dex') }];
  const end = (archive) => archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));

  // All ones is the marker for "look in the zip64 record"; read as a number it would stop the
  // reader short and the build would be measured in part.
  const manyFiles = zip(files);
  manyFiles.writeUInt16LE(0xffff, end(manyFiles) + 10);
  assert.throws(() => zipEntries(manyFiles), /zip64/);

  const farDirectory = zip(files);
  farDirectory.writeUInt32LE(0xffffffff, end(farDirectory) + 16);
  assert.throws(() => zipEntries(farDirectory), /zip64/);
});

test('text is counted compressed; a file that does not compress is counted as it is', () => {
  const text = Buffer.from('member '.repeat(1000));
  const noise = randomBytes(5000);

  assert.ok(transferSize(text) < text.length / 10);
  assert.equal(transferSize(noise), noise.length);
});

test('sorts each file into a part of the app', () => {
  assert.deepEqual(partOf('lib/arm64-v8a/libhermesvm.so'), {
    abi: 'arm64-v8a',
    part: 'native libraries',
  });
  assert.equal(partOf('assets/index.android.bundle').part, 'JavaScript and bundled files');
  assert.equal(partOf('classes2.dex').part, 'Java and Kotlin code');
  assert.equal(partOf('resources.arsc').part, 'resources');
  assert.equal(partOf('res/drawable/icon.png').part, 'resources');
  assert.equal(partOf('AndroidManifest.xml').part, 'other');
});

const build = (arm64, arm32 = 5 * MB) => [
  { name: 'assets/index.android.bundle', size: 3 * MB },
  { name: 'classes.dex', size: 3 * MB },
  { name: 'resources.arsc', size: 1 * MB },
  { name: 'lib/arm64-v8a/libreactnative.so', size: arm64 },
  { name: 'lib/armeabi-v7a/libreactnative.so', size: arm32 },
  { name: 'lib/x86_64/libreactnative.so', size: 40 * MB },
];

test("a phone's download is the shared files plus its own libraries, not the others'", () => {
  const found = downloads(build(9 * MB));

  assert.equal(found['arm64-v8a'].bytes, 16 * MB);
  assert.equal(found['armeabi-v7a'].bytes, 12 * MB);
  assert.equal(found['x86_64'].bytes, 47 * MB);
  assert.deepEqual(found['arm64-v8a'].parts, {
    'JavaScript and bundled files': 3 * MB,
    'Java and Kotlin code': 3 * MB,
    resources: 1 * MB,
    'native libraries': 9 * MB,
  });
});

test('a build inside the budget has no problems, whatever an emulator-only type weighs', () => {
  assert.deepEqual(problemsOf(downloads(build(9 * MB)), BUDGET), []);
});

test('the budget is "under 30 MB": 30 MB itself fails, one byte less passes', () => {
  const shared = 7 * MB;

  assert.deepEqual(problemsOf(downloads(build(30 * MB - shared - 1)), BUDGET), []);
  assert.deepEqual(problemsOf(downloads(build(30 * MB - shared)), BUDGET), [
    'arm64-v8a: the download is 30.0 MB; the budget is under 30 MB',
  ]);
});

test('each processor type over the budget is reported', () => {
  const problems = problemsOf(downloads(build(25 * MB, 24 * MB)), BUDGET);

  assert.equal(problems.length, 2);
  assert.match(problems[0], /^arm64-v8a: the download is 32\.0 MB/);
  assert.match(problems[1], /^armeabi-v7a: the download is 31\.0 MB/);
});

test('a build without a processor type the budget names fails: nothing was measured', () => {
  const emulatorOnly = build(9 * MB).filter((file) => !file.name.startsWith('lib/arm'));

  assert.deepEqual(problemsOf(downloads(emulatorOnly), BUDGET), [
    'arm64-v8a: the build has no native libraries for it, so nothing was measured',
    'armeabi-v7a: the build has no native libraries for it, so nothing was measured',
  ]);
});

test('the report names what each download is made of, largest part first', () => {
  assert.deepEqual(reportOf(downloads(build(9 * MB)), BUDGET), [
    'arm64-v8a: 16.0 MB of 30 MB (native libraries 9.0 MB, JavaScript and bundled files 3.0 MB, Java and Kotlin code 3.0 MB, resources 1.0 MB)',
    'armeabi-v7a: 12.0 MB of 30 MB (native libraries 5.0 MB, JavaScript and bundled files 3.0 MB, Java and Kotlin code 3.0 MB, resources 1.0 MB)',
  ]);
});

test("the figure names the Node and zlib that made it, and says when the Node is not the repository's", () => {
  const node24 = { node: '24.22.1', zlib: '1.3.2.1-motley-285e94b' };
  const node25 = { node: '25.9.0', zlib: '1.2.12' };

  assert.equal(measuredWith(node24), 'Node 24.22.1, zlib 1.3.2.1-motley-285e94b');
  assert.equal(otherNode('24\n', node24), undefined);
  assert.equal(otherNode('v24.1.0', node24), undefined);
  assert.match(otherNode('24\n', node25), /Node 25\.9\.0, not the repository's Node 24 /);
});

// bundletool's figure (1MM-ADR-0086). The table is the CSV of
// `bundletool get-size total --dimensions=ABI`: the dimension, then MIN and MAX in bytes.
const SIZES = [
  'ABI,MIN,MAX',
  'arm64-v8a,15900000,16400000',
  'armeabi-v7a,14100000,14600000',
  'x86,17000000,17500000',
  'x86_64,17200000,17800000',
].join('\n');

test("reads bundletool's table and holds each processor type at its largest download", () => {
  const found = parseSizes(SIZES);
  assert.equal(found['arm64-v8a'].bytes, 16_400_000);
  assert.equal(found['armeabi-v7a'].bytes, 14_600_000);
  assert.deepEqual(problemsOf(found, BUDGET), []);
  assert.deepEqual(reportOf(found, BUDGET), [
    'arm64-v8a: 16.4 MB of 30 MB (bundletool)',
    'armeabi-v7a: 14.6 MB of 30 MB (bundletool)',
  ]);
});

test('the budget is held on the MAX column, not MIN, and columns are found by name', () => {
  const found = parseSizes('MAX,ABI,MIN\r\n30000000,arm64-v8a,1\r\n29999999,armeabi-v7a,1\r\n');
  assert.deepEqual(problemsOf(found, BUDGET), [
    'arm64-v8a: the download is 30.0 MB; the budget is under 30 MB',
  ]);
});

test('a type split by another dimension is held at its largest row', () => {
  const found = parseSizes(
    'ABI,SCREEN_DENSITY,MIN,MAX\narm64-v8a,xxhdpi,1,31000000\narm64-v8a,mdpi,1,12000000\n' +
      'armeabi-v7a,mdpi,1,9000000',
  );
  assert.equal(found['arm64-v8a'].bytes, 31_000_000);
  assert.equal(problemsOf(found, BUDGET).length, 1);
});

test('a table without a type the budget names fails: nothing was measured for it', () => {
  assert.deepEqual(problemsOf(parseSizes('ABI,MIN,MAX\narm64-v8a,1,2'), BUDGET), [
    'armeabi-v7a: the build has no native libraries for it, so nothing was measured',
  ]);
});

test('anything that is not a readable size table is an error, never a pass', () => {
  assert.throws(() => parseSizes(''), /not a bundletool size table/);
  assert.throws(() => parseSizes('MIN,MAX\n1,2'), /not a bundletool size table/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\n'), /has no rows/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\narm64-v8a,1,lots'), /not readable/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\n,1,2'), /not readable/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\narm64-v8a,1,-3'), /not readable/);
  // An empty cell is not a download of 0 bytes.
  assert.throws(() => parseSizes('ABI,MIN,MAX\narm64-v8a,1,\narmeabi-v7a,1,'), /not readable/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\narm64-v8a,1'), /not readable/);
  assert.throws(() => parseSizes('ABI,MIN,MAX\narm64-v8a,1,1e7'), /not readable/);
});

test('the universal APK is recorded as a file size and an estimate, and is not a budget', () => {
  const estimate = downloads([
    { name: 'classes.dex', size: 4 * MB },
    { name: 'lib/arm64-v8a/libapp.so', size: 9 * MB },
    { name: 'lib/armeabi-v7a/libapp.so', size: 7 * MB },
    { name: 'lib/x86/libapp.so', size: 50 * MB },
  ]);
  assert.deepEqual(universalLines(115 * MB, estimate, BUDGET), [
    'universal APK: 115.0 MB as a file (recorded, not a budget)',
    'estimate from it, arm64-v8a: 13.0 MB of 30 MB (native libraries 9.0 MB, Java and Kotlin code 4.0 MB)',
    'estimate from it, armeabi-v7a: 11.0 MB of 30 MB (native libraries 7.0 MB, Java and Kotlin code 4.0 MB)',
  ]);
});
