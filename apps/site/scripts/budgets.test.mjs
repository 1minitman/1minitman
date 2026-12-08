import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkSite,
  references,
  staticImports,
  styleImages,
  transferSize,
} from '../../../scripts/check-bundle-budgets.mjs';

// The size check of the repository root (scripts/check-bundle-budgets.mjs), tested here because
// this workspace has the test runner and the website is its first section.
const budgets = JSON.parse(readFileSync(new URL('../../../budgets.json', import.meta.url), 'utf8'));

test('budgets.json holds the website numbers of 1MM-STD-01 §4.2', () => {
  assert.deepEqual(budgets.site, {
    dist: 'apps/site/dist',
    homePages: ['/', '/pcm/', '/fr/'],
    htmlKb: 40,
    cssKb: 30,
    jsKb: { home: 50, other: 80 },
    fontKb: 60,
    heroKb: 60,
    heroPattern: '/hero[^/]*\\.(?:svg|png|jpe?g|webp|avif)$',
    firstViewKb: 500,
  });
});

test('text is counted compressed, fonts and raster images as they are', () => {
  const text = Buffer.from('a'.repeat(10_000));
  assert.ok(transferSize('/page.html', text) < 200);
  assert.ok(transferSize('/art/hero.svg', text) < 200);
  assert.equal(transferSize('/_astro/font.woff2', text), 10_000);
  assert.equal(transferSize('/photo.avif', text), 10_000);
});

test('a page’s stylesheets, scripts and eager images are found; lazy images and icons are not', () => {
  const html = `<link rel="stylesheet" href="/_astro/a.css"><link rel="icon" href="/favicon.svg">
    <link rel='modulepreload' href=/_astro/chunk.js><script type="module" src="/_astro/b.js"></script>
    <script>inline()</script><img src="/art/hero.svg" alt=""><img loading="lazy" src="/art/below.png">`;
  assert.deepEqual(references(html), {
    css: ['/_astro/a.css'],
    js: ['/_astro/chunk.js', '/_astro/b.js'],
    images: ['/art/hero.svg'],
  });
});

test('images named by srcset, source, preload, poster and stylesheet url() are found', () => {
  const html = `<img src="/a.png" srcset="/a.png 1x, /a2.png 2x">
    <img loading="lazy" src="/lazy.png" srcset="/lazy2.png 2x">
    <picture><source srcset="/b.avif 1x, /b2.avif 2x" type="image/avif"><img src="/b.png"></picture>
    <link rel="preload" as="image" href="/c.png" imagesrcset="/c2.png 2x">
    <link rel="preload" as="font" href="/f.woff2"><video poster="/poster.jpg" src="/v.mp4"></video>`;
  assert.deepEqual(references(html).images, [
    '/a.png',
    '/a.png',
    '/a2.png',
    '/b.avif',
    '/b2.avif',
    '/b.png',
    '/c.png',
    '/c2.png',
    '/poster.jpg',
  ]);
  assert.deepEqual(
    styleImages(
      `@font-face{src:url(/f.woff2) format("woff2")}.a{background:url("/bg.png")}.b{background:url( '../art/x.svg' )}`,
    ),
    ['/bg.png', '../art/x.svg'],
  );
});

test('modules imported by a fixed address are followed', () => {
  assert.deepEqual(
    staticImports('import{a}from"./a.js";import"./b.js";const c=import("../c.js");x.from("y")'),
    ['./a.js', './b.js', '../c.js'],
  );
});

/** A small build: path → file, sized as the check sizes it. */
const build = (entries) =>
  new Map(
    Object.entries(entries).map(([name, content]) => {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
      return [name, { bytes, transfer: transferSize(name, bytes) }];
    }),
  );
// Bytes with no pattern do not compress, so a file of n of them costs about n on the wire.
// A fixed seed keeps the test the same on every run.
const noise = (n) => {
  let state = 0x9e3779b9;
  const bytes = Buffer.alloc(n);
  for (let i = 0; i < n; i += 1) {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    bytes[i] = (t ^ (t >>> 14)) & 0xff;
  }
  return bytes;
};
const page =
  '<link rel="stylesheet" href="/_astro/a.css"><script src="/_astro/a.js"></script><img src="/art/hero-a.png">';
const good = () => ({
  '/index.html': page,
  '/pcm/index.html': page,
  '/fr/index.html': page,
  '/help/index.html': page,
  '/_astro/a.css': 'body{}',
  '/_astro/a.js': 'import"./b.js"',
  '/_astro/b.js': 'x()',
  '/_astro/manrope-latin-wght-normal.x.woff2': noise(20_000),
  '/_astro/manrope-latin-ext-wght-normal.x.woff2': noise(10_000),
  '/_astro/manrope-greek-wght-normal.x.woff2': noise(90_000),
  '/art/hero-a.png': noise(30_000),
});
const problemsOf = (entries) => checkSite(build(entries), budgets.site).problems;

test('a build within every budget has no problem; fonts for other scripts are not counted', () => {
  assert.deepEqual(problemsOf(good()), []);
});

test('each budget is reported when it is broken', () => {
  assert.match(
    problemsOf({ ...good(), '/index.html': page + noise(41_000).toString('latin1') })[0],
    /^\/ HTML: .* over the 40 KB budget$/,
  );
  assert.match(
    problemsOf({ ...good(), '/_astro/a.css': noise(31_000) }).join('\n'),
    /\/ CSS: .* over the 30 KB budget/,
  );
  assert.match(
    problemsOf({ ...good(), '/art/hero-a.png': noise(61_000) })[0],
    /^hero image \/art\/hero-a\.png: .* over the 60 KB budget$/,
  );
  assert.match(
    problemsOf({ ...good(), '/_astro/manrope-latin-ext-wght-normal.x.woff2': noise(41_000) })[0],
    /^text font .* over the 60 KB budget$/,
  );
});

test('JavaScript is 50 KB on a home page and 80 KB elsewhere, imports included', () => {
  // 60 KB reached through an import: over on the three home pages, within on /help/.
  const problems = problemsOf({ ...good(), '/_astro/b.js': noise(60_000) });
  assert.deepEqual(
    problems.map((problem) => problem.split(':')[0]),
    ['/fr/ first-view JavaScript', '/ first-view JavaScript', '/pcm/ first-view JavaScript'],
  );
  assert.equal(problemsOf({ ...good(), '/_astro/b.js': noise(81_000) }).length, 4);
});

test('the first view adds the page, its CSS, JavaScript, text font and eager images', () => {
  const heavy =
    '<img src="/a.png"><img src="/b.png"><img src="/c.png"><img src="/d.png"><img src="/e.png"><img src="/f.png"><img src="/g.png"><img src="/h.png"><img src="/i.png"><img src="/j.png">';
  const images = Object.fromEntries(
    'abcdefghij'.split('').map((n) => [`/${n}.png`, noise(48_000)]),
  );
  const problems = problemsOf({ ...good(), ...images, '/help/index.html': page + heavy });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^\/help\/ first view .* over the 500 KB budget$/);
  // The same images lazy-loaded are below the fold: no problem.
  assert.deepEqual(
    problemsOf({
      ...good(),
      ...images,
      '/help/index.html': page + heavy.replaceAll('<img ', '<img loading="lazy" '),
    }),
    [],
  );
});

test('a missing file, a missing home page and a build without fonts are problems, not passes', () => {
  const { '/_astro/a.css': _css, ...noCss } = good();
  assert.match(
    problemsOf(noCss).join('\n'),
    /asks for \/_astro\/a\.css, which is not in the build/,
  );
  const { '/fr/index.html': _fr, ...noFr } = good();
  assert.deepEqual(problemsOf(noFr), ['home page /fr/ is not in the build']);
  assert.match(problemsOf({ '/index.html': '' }).join('\n'), /no Latin font file found/);
  const { '/art/hero-a.png': _hero, ...noHero } = good();
  assert.match(
    problemsOf({ ...noHero, '/art/banner.png': noise(10) }).join('\n'),
    /hero images: no file matches the pattern/,
  );
});

test('an image a stylesheet or a srcset names counts in the first view', () => {
  const big = noise(480_000);
  assert.deepEqual(problemsOf({ ...good(), '/art/bg.png': big }), []);
  assert.match(
    problemsOf({
      ...good(),
      '/art/bg.png': big,
      '/_astro/a.css': 'body{background:url(/art/bg.png)}',
    })[0],
    /first view .* over the 500 KB budget$/,
  );
  const wide = page.replace(
    '<img src="/art/hero-a.png">',
    '<img src="/art/hero-a.png" srcset="/art/bg.png 2x">',
  );
  assert.match(
    problemsOf({ ...good(), '/art/bg.png': big, '/help/index.html': wide })[0],
    /^\/help\/ first view .* over the 500 KB budget$/,
  );
});
