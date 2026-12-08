// App download size (MOD-00-OPS-05, GAP-STD01-07). The budget is in budgets.json at the
// repository root (`app`); this script measures a release build of the Android app against it
// and fails when it is broken.
//   pnpm --filter @1minitman/mobile check:size            (after a release build, USAGE §7)
//   pnpm --filter @1minitman/mobile check:size -- --report --apk <path to an .apk>
//   pnpm --filter @1minitman/mobile check:size -- --sizes <csv> --apk <universal .apk>  (CI)
//
// In CI (job `app-size`, 1MM-ADR-0086) the budget is held on bundletool's own figure: the
// maximum download, per processor type, of the APKs the store would send a phone from the
// release bundle (`bundletool get-size total --dimensions=ABI`, given with --sizes). The
// universal APK made from the same bundle is then only recorded: its file size and the estimate
// below, for comparison, neither of which fails the check (GAP-MOD00-68 (a), (b)).
//
// Without --sizes, the estimate below is what is held against the budget (a machine with no
// bundletool).
//
// The budget is "download under 30 MB" (1MM-STD-01 §4.2, [TR §15.1]). What a member downloads is
// not the APK file: the store sends each phone the files every phone needs and the native
// libraries for that phone's processor only, compressed. So for each processor type in the
// budget the script adds up those files, each counted gzip-compressed (or as it is, when that is
// smaller), and the largest total is held against the budget.
// This is an estimate made from the build, not the figure the store reports: the store may
// compress harder, and it also splits by screen density and language, both of which make the
// real download smaller, never larger. 1 MB is 1,000,000 bytes.
// The figure also depends on the compressor: Node versions ship different zlib libraries, and
// the same build measured 16.0 MB with zlib 1.2.12 and 16.5 MB with Node 24's zlib 1.3.2.1 on
// 8 Dec 2026. The repository's Node (.nvmrc), which CI runs, is the one the budget is held on;
// the script prints the versions with the figure and says when the Node is another one.
// iOS is not measured: the per-device size comes from a signed archive thinned by the App Store.
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, inflateRawSync } from 'node:zlib';

const MB = 1_000_000;
const END_OF_DIRECTORY = 0x06054b50;
const DIRECTORY_ENTRY = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const STORED = 0;
const DEFLATED = 8;

/**
 * The files of a zip archive (an APK is one), read from its central directory. Each entry has
 * its name and `read()`, which gives the file as it is after unpacking.
 */
export function zipEntries(archive) {
  // The directory's own record is at the end, before an optional comment of up to 65,535 bytes.
  let end = -1;
  for (let at = archive.length - 22; at >= Math.max(0, archive.length - 22 - 0xffff); at -= 1) {
    if (archive.readUInt32LE(at) === END_OF_DIRECTORY) {
      end = at;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip archive (no end-of-directory record)');
  const count = archive.readUInt16LE(end + 10);
  let at = archive.readUInt32LE(end + 16);
  // An archive too large for these fields (more than 65,534 files, or 4 GB) writes all ones in
  // them and keeps the real numbers in a zip64 record, which this reader does not read. Reading
  // on would measure only part of the build, so it is refused.
  if (count === 0xffff || at === 0xffffffff) {
    throw new Error('the archive uses zip64 (too many files or too large), which is not supported');
  }
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(at) !== DIRECTORY_ENTRY) {
      throw new Error(`the zip directory is damaged at entry ${index + 1}`);
    }
    const method = archive.readUInt16LE(at + 10);
    const packed = archive.readUInt32LE(at + 20);
    const nameLength = archive.readUInt16LE(at + 28);
    const extraLength = archive.readUInt16LE(at + 30);
    const commentLength = archive.readUInt16LE(at + 32);
    const header = archive.readUInt32LE(at + 42);
    const name = archive.toString('utf8', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;
    entries.push({
      name,
      read() {
        if (archive.readUInt32LE(header) !== LOCAL_HEADER) {
          throw new Error(`${name}: its file header is damaged`);
        }
        // The file's own header repeats the name and may carry different extra bytes.
        const start =
          header + 30 + archive.readUInt16LE(header + 26) + archive.readUInt16LE(header + 28);
        const bytes = archive.subarray(start, start + packed);
        if (method === STORED) return bytes;
        if (method === DEFLATED) return inflateRawSync(bytes);
        throw new Error(`${name}: compression method ${method} is not supported`);
      },
    });
  }
  return entries;
}

/** Bytes a file costs on the wire: gzip, or the file itself when it is compressed already. */
export function transferSize(bytes) {
  return Math.min(bytes.length, gzipSync(bytes, { level: 9 }).length);
}

/** Which part of the app a file belongs to, for the report. */
export function partOf(name) {
  const library = /^lib\/([^/]+)\//.exec(name);
  if (library) return { abi: library[1], part: 'native libraries' };
  if (name.startsWith('assets/')) return { part: 'JavaScript and bundled files' };
  if (/^classes\d*\.dex$/.test(name)) return { part: 'Java and Kotlin code' };
  if (name.startsWith('res/') || name === 'resources.arsc') return { part: 'resources' };
  return { part: 'other' };
}

/**
 * The download for each processor type found in the build: the files every phone gets plus that
 * type's native libraries. `files` are `{ name, size }` with size as it travels.
 */
export function downloads(files) {
  const shared = {};
  const perAbi = {};
  for (const { name, size } of files) {
    const { abi, part } = partOf(name);
    const parts = abi ? (perAbi[abi] ??= {}) : shared;
    parts[part] = (parts[part] ?? 0) + size;
  }
  const sum = (parts) => Object.values(parts).reduce((total, size) => total + size, 0);
  return Object.fromEntries(
    Object.entries(perAbi).map(([abi, own]) => [
      abi,
      { bytes: sum(shared) + sum(own), parts: { ...shared, ...own } },
    ]),
  );
}

const mb = (bytes) => `${(bytes / MB).toFixed(1)} MB`;

/**
 * Reads the CSV of `bundletool get-size total --dimensions=ABI`: a header naming the columns
 * (the dimensions, then MIN and MAX, in bytes) and one row per processor type. Gives each type's
 * largest download in the shape `downloads` gives, so the same budget check applies. Anything
 * that is not that table is an error: a check that read nothing must not pass.
 */
export function parseSizes(csv) {
  const rows = csv
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(','));
  const header = rows.shift() ?? [];
  const abiAt = header.indexOf('ABI');
  const maxAt = header.indexOf('MAX');
  if (abiAt < 0 || maxAt < 0) {
    throw new Error(`not a bundletool size table with ABI and MAX columns: "${header.join(',')}"`);
  }
  if (rows.length === 0) throw new Error('the bundletool size table has no rows');
  const found = {};
  for (const row of rows) {
    const abi = row[abiAt];
    // Digits only: Number('') is 0, and an empty cell must never read as a download of nothing.
    const cell = (row[maxAt] ?? '').trim();
    const max = /^\d+$/.test(cell) ? Number(cell) : Number.NaN;
    if (!abi || !Number.isSafeInteger(max)) {
      throw new Error(`a row of the bundletool size table is not readable: "${row.join(',')}"`);
    }
    // A type listed twice (another dimension split it) is held at its largest download.
    found[abi] = { bytes: Math.max(found[abi]?.bytes ?? 0, max), parts: {} };
  }
  return found;
}

/**
 * What is wrong with a build's downloads under a budget of `{ abis, downloadMb }`. A processor
 * type the budget names and the build lacks is a failure, not a pass: nothing was measured.
 */
export function problemsOf(found, budget) {
  const problems = [];
  for (const abi of budget.abis) {
    const download = found[abi];
    if (!download) {
      problems.push(`${abi}: the build has no native libraries for it, so nothing was measured`);
    } else if (download.bytes >= budget.downloadMb * MB) {
      problems.push(
        `${abi}: the download is ${mb(download.bytes)}; the budget is under ${budget.downloadMb} MB`,
      );
    }
  }
  return problems;
}

/**
 * One line per processor type, with what the total is made of, largest first. A figure from
 * bundletool has no parts, and its line says where it came from.
 */
export function reportOf(found, budget) {
  return budget.abis
    .filter((abi) => found[abi])
    .map((abi) => {
      const parts = Object.entries(found[abi].parts)
        .sort(([, a], [, b]) => b - a)
        .map(([part, size]) => `${part} ${mb(size)}`)
        .join(', ');
      return `${abi}: ${mb(found[abi].bytes)} of ${budget.downloadMb} MB (${parts || 'bundletool'})`;
    });
}

/** The lines recorded about the universal APK: its file size and the estimate made from it. */
export function universalLines(fileBytes, estimate, budget) {
  return [
    `universal APK: ${mb(fileBytes)} as a file (recorded, not a budget)`,
    ...reportOf(estimate, budget).map((line) => `estimate from it, ${line}`),
  ];
}

/** What made the figure: the estimate is only comparable between runs with the same zlib. */
export const measuredWith = (versions = process.versions) =>
  `Node ${versions.node}, zlib ${versions.zlib}`;

/** A sentence when this Node is not the repository's major version (.nvmrc), else nothing. */
export function otherNode(wanted, versions = process.versions) {
  const major = (text) => String(text).trim().replace(/^v/, '').split('.')[0];
  if (major(wanted) === major(versions.node)) return undefined;
  return (
    `this is Node ${versions.node}, not the repository's Node ${major(wanted)} (.nvmrc): ` +
    'its compressor can differ, and with it the estimate (one build read 16.0 and 16.5 MB)'
  );
}

/** The value after `flag`, or undefined when the flag is absent; exits when it has no value. */
function valueOf(args, flag) {
  if (!args.includes(flag)) return undefined;
  const value = args[args.indexOf(flag) + 1];
  if (!value || value.startsWith('--')) {
    console.error(`app size: ${flag} needs a path after it`);
    process.exit(1);
  }
  return resolve(value);
}

const estimateOf = (apk) =>
  downloads(
    zipEntries(readFileSync(apk)).map((entry) => ({
      name: entry.name,
      size: transferSize(entry.read()),
    })),
  );

/** Also into the job summary when GitHub Actions gives one, so the figures stay with the run. */
function record(lines, { print = true } = {}) {
  if (print) for (const line of lines) console.log(`  ${line}`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, lines.map((line) => `- ${line}\n`).join(''));
}

function main() {
  const root = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
  const args = process.argv.slice(2);
  const budgets = JSON.parse(readFileSync(join(root, 'budgets.json'), 'utf8'));
  // One section per platform. iOS gets its own when a signed build can be measured (GAP-MOD00-68).
  const platform = 'android';
  const budget = budgets.app?.[platform];
  if (!budget) {
    console.error(`app size: budgets.json has no app.${platform} section`);
    process.exit(1);
  }
  const sizes = valueOf(args, '--sizes');
  const given = valueOf(args, '--apk');
  const apk = given ?? join(root, budget.apk);
  for (const file of sizes ? [sizes, ...(given ? [given] : [])] : [apk]) {
    if (!existsSync(file)) {
      console.error(`app size: nothing at ${file}. Make a release build first (docs/USAGE.md §7).`);
      process.exit(1);
    }
  }

  let found;
  try {
    found = sizes ? parseSizes(readFileSync(sizes, 'utf8')) : estimateOf(apk);
  } catch (error) {
    console.error(`app size: ${error.message}`);
    process.exit(1);
  }
  const problems = problemsOf(found, budget);
  if (args.includes('--report') || problems.length > 0) {
    for (const line of reportOf(found, budget)) console.log(`  ${line}`);
  }
  if (sizes && given) record(universalLines(statSync(given).size, estimateOf(given), budget));
  if (problems.length > 0) {
    console.error(`app size: ${problems.length} over budget or not measured`);
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  const largest = Math.max(...budget.abis.map((abi) => found[abi].bytes));
  const how = sizes
    ? "bundletool's figure for the release bundle"
    : `estimated from the build with ${measuredWith()}`;
  const line =
    `Android download at most ${mb(largest)} of ${budget.downloadMb} MB ` +
    `(${budget.abis.join(', ')}; ${how}, iOS not measured)`;
  console.log(`app size: ${line}`);
  if (sizes) record([line], { print: false });
  const note = otherNode(readFileSync(join(root, '.nvmrc'), 'utf8'));
  if (note && (!sizes || given)) console.log(`app size: ${note}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
