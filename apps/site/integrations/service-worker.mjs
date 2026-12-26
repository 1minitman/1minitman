// Writes dist/sw.js from src/sw/sw.js once the pages exist (W38, MOD-00-WEB-02): the list of files
// to keep for offline use, and a version that changes whenever one of them changes.
//
// Kept: the offline page of each locale and every same-origin file those pages load, and the
// legal pages when they have been built. Everything else is decided at run time by the worker.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'parse5';

/** Same-origin files a page loads: stylesheets, scripts, icons and images. */
function pageAssets(html) {
  const found = new Set();
  const visit = (node) => {
    const attr = (name) => node.attrs?.find((a) => a.name === name)?.value;
    const rel = attr('rel') ?? '';
    const url =
      node.tagName === 'link' && /stylesheet|icon/.test(rel)
        ? attr('href')
        : node.tagName === 'script' || node.tagName === 'img'
          ? attr('src')
          : undefined;
    if (url?.startsWith('/') && !url.startsWith('//')) found.add(url.split(/[?#]/)[0]);
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(parse(html));
  return found;
}

/** The built file behind a route such as /fr/offline, or undefined when it was not built. */
const builtFile = (out, route) =>
  [join(out, `${route}.html`), join(out, route, 'index.html')].find((file) => existsSync(file));

/**
 * @param {{ source: URL, removal: URL, remove?: boolean, locales: string[], offlinePath: string, keepPaths: string[], fonts: RegExp }} options
 *   `locales` are the path prefixes ('' for the default locale); a prefix whose offline page
 *   this build did not make (a disabled locale) is skipped. `fonts` picks, among the font
 *   files the kept stylesheets name, the ones to keep. `remove: true` ships `removal` as sw.js:
 *   the worker that deletes what was stored and unregisters itself on every device.
 */
export default function serviceWorker({
  source,
  removal,
  remove = false,
  locales,
  offlinePath,
  keepPaths,
  fonts,
}) {
  return {
    name: 'site-service-worker',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const out = fileURLToPath(dir);
        if (remove) {
          await writeFile(join(out, 'sw.js'), await readFile(removal, 'utf8'));
          logger.warn(
            'sw.js written as the REMOVAL worker: it unregisters the service worker everywhere',
          );
          return;
        }
        const precache = new Set();
        const hash = createHash('sha256');
        for (const prefix of locales) {
          const offline = `${prefix}${offlinePath}`;
          const offlineFile = builtFile(out, offline);
          if (!offlineFile) {
            // P-1084: a locale the config disables is not built (STD-17 §7); English always is.
            if (prefix === '') throw new Error(`The offline page ${offline} was not built.`);
            logger.info(`${offline} not built (locale not enabled): not kept`);
            continue;
          }
          for (const route of [offline, ...keepPaths.map((path) => `${prefix}${path}`)]) {
            const file = builtFile(out, route);
            if (!file) continue; // A legal page that is not built yet.
            // The address Cloudflare Pages serves without a redirect: a folder's index page ends
            // in a slash. A redirected copy cannot answer a navigation from the worker.
            precache.add(file.endsWith(`${sep}index.html`) ? `${route}/` : route);
            const html = await readFile(file, 'utf8');
            hash.update(html);
            for (const asset of pageAssets(html)) precache.add(asset);
          }
        }
        // The font: named by url() inside the kept stylesheets, not by a tag.
        for (const path of [...precache].filter((p) => p.endsWith('.css'))) {
          const css = await readFile(join(out, path), 'utf8');
          for (const [, url] of css.matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/g)) {
            if (url.startsWith('/') && fonts.test(url)) precache.add(url);
          }
        }
        const list = [...precache].sort();
        for (const path of list) {
          const file = join(out, path);
          if (!path.split('/').at(-1).includes('.')) continue; // A page: already hashed above.
          if (!existsSync(file))
            throw new Error(`The offline list names ${path}, which was not built.`);
          hash.update(await readFile(file));
        }
        const template = await readFile(source, 'utf8');
        hash.update(template);
        const worker = template
          .replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 12)))
          .replace("'__PRECACHE__'", JSON.stringify(JSON.stringify(list)));
        if (worker.includes('__VERSION__') || worker.includes('__PRECACHE__')) {
          throw new Error(
            'src/sw/sw.js: the VERSION and PRECACHE placeholders were not both found.',
          );
        }
        await writeFile(join(out, 'sw.js'), worker);
        logger.info(`sw.js written: ${list.length} files kept for offline use`);
      },
    },
  };
}
