import { APP_LOCALES, type AppLocale } from '@1minitman/contracts';
import { createDatabase } from '@1minitman/db';
import { readCatalogue, writeCatalogue } from '@1minitman/i18n/files';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadEnv } from '../config/env';
import {
  bundleText,
  createTranslationsModule,
  mergeBundle,
  snapshotStoreFromEnv,
  type Strings,
  type Translations,
} from '../modules/translations';

// The two repository commands between `packages/i18n` and `i18n_strings` (TRX-036, TRX-129):
//
//   pnpm i18n:import [--locale en]   bundle -> database: inserts the keys the database lacks
//                                     (English `published`, Naija and French `draft`); never
//                                     overwrites a row; any bad entry stops the run, nothing written
//   pnpm i18n:export [--check]       published catalogue -> bundle: writes each locale's newest
//                                     publish into its bundle file; --check only reports (exit 1)
//
// Both read the settings the API reads (`.env.development` locally). The import is audited as
// `i18n.import` by the system.

/** `packages/i18n/src/locales`, from this file's place in the repository. */
export const BUNDLE_DIR = fileURLToPath(
  new URL('../../../../packages/i18n/src/locales/', import.meta.url),
);

const USAGE = 'usage: i18n-bundle import [--locale en|pcm|fr] | export [--check] [--locale ...]';

const IMPORT_REASON = 'Bundle import from packages/i18n (pnpm i18n:import, TRX-036)';

export interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Standard output and error; Bun's console methods need no binding. */
const CONSOLE_IO: Io = { out: console.log, err: console.error };

export interface BundleFiles {
  read(locale: AppLocale): Promise<Strings>;
  write(locale: AppLocale, text: string): Promise<void>;
}

/**
 * The bundle files in `dir`. English is one file per namespace since P-0918 (TRX-693): it is read
 * merged and written split, through the i18n package's own file functions; pcm and fr are one file.
 */
export const directoryBundleFiles = (dir: string): BundleFiles => ({
  read: async (locale) =>
    locale === 'en'
      ? (readCatalogue('en', dir) as Strings)
      : (JSON.parse(await readFile(join(dir, `${locale}.json`), 'utf8')) as Strings),
  write: async (locale, text) => {
    if (locale === 'en') {
      writeCatalogue('en', JSON.parse(text) as Record<string, string>, dir);
      return;
    }
    await writeFile(join(dir, `${locale}.json`), text, 'utf8');
  },
});

const parse = (argv: readonly string[]) => {
  const [command, ...rest] = argv;
  let check = false;
  let locales: AppLocale[] = [...APP_LOCALES];
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === '--check' && command === 'export') check = true;
    else if (flag === '--locale') {
      const value = rest[i + 1];
      if (!(APP_LOCALES as readonly unknown[]).includes(value)) return null;
      locales = [value as AppLocale];
      i += 1;
    } else return null;
  }
  if (command !== 'import' && command !== 'export') return null;
  return { command, check, locales } as const;
};

/** Runs one command; the exit code is 0 when done, 1 when refused or out of date, 2 on usage. */
export const runI18nBundle = async (
  argv: readonly string[],
  deps: { translations: Translations; files: BundleFiles; io: Io },
): Promise<number> => {
  const args = parse(argv);
  if (!args) {
    deps.io.err(USAGE);
    return 2;
  }
  const { translations, files, io } = deps;
  let failed = false;
  for (const locale of args.locales) {
    if (args.command === 'import') {
      const result = await translations.importBundle(
        { actorKind: 'system', reason: IMPORT_REASON },
        locale,
        await files.read(locale),
      );
      if (!result.ok) {
        failed = true;
        io.err(`${locale}: refused, nothing written`);
        for (const problem of result.problems) io.err(`  ${problem}`);
        continue;
      }
      io.out(`${locale}: ${result.inserted} of ${result.offered} inserted`);
      continue;
    }
    const served = await translations.catalogue(locale);
    const { strings } = JSON.parse(served.body) as { strings: Strings };
    const { bundle, changed } = mergeBundle(await files.read(locale), strings);
    if (changed === 0) {
      io.out(`${locale}: up to date with version ${served.version}`);
    } else if (args.check) {
      failed = true;
      io.err(`${locale}: ${changed} key(s) differ from version ${served.version}`);
    } else {
      await files.write(locale, bundleText(bundle));
      io.out(`${locale}: ${changed} key(s) written from version ${served.version}`);
    }
  }
  return failed ? 1 : 0;
};

/**
 * The command as run from the shell: the API's settings, its two pools, the snapshot directory
 * and the bundle files in `packages/i18n`. The pools are closed before it returns.
 */
export const runI18nBundleFromEnv = async (
  argv: readonly string[],
  overrides: { files?: BundleFiles; io?: Io; source?: Record<string, string | undefined> } = {},
): Promise<number> => {
  const env = loadEnv(overrides.source);
  const options = { appEnv: env.APP_ENV, max: 2, applicationName: 'i18n-bundle' } as const;
  const adminDatabase = createDatabase({
    ...options,
    url: env.ADMIN_DATABASE_URL,
    surface: 'admin',
  });
  const memberDatabase = createDatabase({ ...options, url: env.DATABASE_URL, surface: 'member' });
  try {
    return await runI18nBundle(argv, {
      translations: createTranslationsModule({
        adminDatabase,
        memberDatabase,
        snapshots: snapshotStoreFromEnv(env),
      }),
      files: overrides.files ?? directoryBundleFiles(BUNDLE_DIR),
      io: overrides.io ?? CONSOLE_IO,
    });
  } finally {
    await Promise.all([adminDatabase.close(), memberDatabase.close()]);
  }
};

if (import.meta.main) process.exit(await runI18nBundleFromEnv(Bun.argv.slice(2)));
