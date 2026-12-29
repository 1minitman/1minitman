import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkImages,
  currentDigest,
  imageReferences,
  MANIFEST_TYPES,
  parseReference,
  report,
  sourceFiles,
} from '../../../scripts/check-image-digests.mjs';

// `pnpm images:check-digests` (scripts/check-image-digests.mjs; P-1224, TRX-998), tested here
// because this workspace has the test runner. The registry is a fake: no test reaches the network.

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const OLD = `sha256:${'a'.repeat(64)}`;
const NEW = `sha256:${'b'.repeat(64)}`;

/** A fake Docker Hub: `tags` maps `repository:tag` to its digest now. Records each request. */
const registry = (tags) => {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({ url, init });
    if (url.startsWith('https://auth.docker.io/token')) {
      return new Response(JSON.stringify({ token: 'anonymous' }), { status: 200 });
    }
    const match = /^https:\/\/registry-1\.docker\.io\/v2\/(.+)\/manifests\/([^/]+)$/.exec(url);
    const digest = match && tags[`${match[1]}:${match[2]}`];
    if (!digest) return new Response(null, { status: 404 });
    return new Response(null, { status: 200, headers: { 'docker-content-digest': digest } });
  };
  return { fetchImpl, requests };
};

test('reads FROM lines with their ARG defaults, and skips earlier stages', () => {
  const dockerfile = [
    'ARG BUN_VERSION=1.5.0',
    `ARG BUN_DIGEST=${OLD}`,
    `FROM node:24-slim@${OLD} AS build`,
    'RUN echo $BUN_VERSION',
    'FROM build AS test',
    'FROM oven/bun:${BUN_VERSION}-slim@${BUN_DIGEST} AS run',
    'FROM --platform=linux/amd64 $UNKNOWN',
  ].join('\n');
  assert.deepEqual(imageReferences(dockerfile, 'dockerfile'), [
    { line: 3, reference: `node:24-slim@${OLD}` },
    { line: 6, reference: `oven/bun:1.5.0-slim@${OLD}` },
    { line: 7, reference: '$UNKNOWN' },
  ]);
});

test('reads image: lines in YAML, quoted or not, and skips expressions', () => {
  const yaml = [
    'services:',
    '  db:',
    `    image: postgis/postgis:16-3.4@${OLD}`,
    `    image: "redis:7-alpine@${NEW}" # cache`,
    '    image: ${{ matrix.image }}',
  ].join('\n');
  assert.deepEqual(imageReferences(yaml, 'yaml'), [
    { line: 3, reference: `postgis/postgis:16-3.4@${OLD}` },
    { line: 4, reference: `redis:7-alpine@${NEW}` },
  ]);
});

test('splits a reference: official images under library/, a registry host kept apart', () => {
  assert.deepEqual(parseReference(`node:24-slim@${OLD}`), {
    reference: `node:24-slim@${OLD}`,
    registry: undefined,
    repository: 'library/node',
    tag: '24-slim',
    digest: OLD,
  });
  assert.equal(parseReference(`oven/bun:1.5.0-slim@${OLD}`).repository, 'oven/bun');
  assert.equal(parseReference('redis').tag, 'latest');
  assert.equal(parseReference('redis').digest, null);
  assert.equal(parseReference(`ghcr.io/org/app:1@${OLD}`).registry, 'ghcr.io');
  assert.equal(parseReference(`localhost:5000/app:1@${OLD}`).registry, 'localhost:5000');
});

test('asks Docker Hub anonymously, by HEAD, for the index digest first', async () => {
  const { fetchImpl, requests } = registry({ 'library/node:24-slim': NEW });
  assert.equal(await currentDigest(parseReference('node:24-slim'), fetchImpl), NEW);
  assert.match(requests[0].url, /scope=repository:library\/node:pull$/);
  assert.equal(requests[1].init.method, 'HEAD');
  assert.equal(requests[1].init.headers.authorization, 'Bearer anonymous');
  assert.equal(requests[1].init.headers.accept.split(', ')[0], MANIFEST_TYPES[0]);
});

test('current, behind, unpinned, unchecked and error, each reported once with every use', async () => {
  const files = {
    'infra/docker/a.Dockerfile': `FROM node:24-slim@${OLD} AS build\nFROM oven/bun:1.5.0-slim@${OLD}`,
    'docker-compose.yml': `    image: redis:7-alpine\n    image: ghcr.io/org/app:1@${OLD}\n    image: postgis/postgis:16-3.4@${OLD}`,
    '.github/workflows/ci.yml': `        image: oven/bun:1.5.0-slim@${OLD}`,
  };
  const { fetchImpl } = registry({
    'library/node:24-slim': OLD,
    'oven/bun:1.5.0-slim': NEW,
  });
  const results = await checkImages(
    [
      { path: 'infra/docker/a.Dockerfile', kind: 'dockerfile' },
      { path: 'docker-compose.yml', kind: 'yaml' },
      { path: '.github/workflows/ci.yml', kind: 'yaml' },
    ],
    (path) => files[path],
    fetchImpl,
  );
  const by = Object.fromEntries(results.map((r) => [r.repository, r]));
  assert.equal(by['library/node'].state, 'current');
  assert.equal(by['oven/bun'].state, 'behind');
  assert.equal(by['oven/bun'].now, NEW);
  assert.deepEqual(by['oven/bun'].where, [
    'infra/docker/a.Dockerfile:2',
    '.github/workflows/ci.yml:1',
  ]);
  assert.equal(by['library/redis'].state, 'unpinned');
  assert.equal(by['org/app'].state, 'unchecked');
  assert.equal(by['postgis/postgis'].state, 'error');
  assert.match(by['postgis/postgis'].error, /HTTP 404/);
  assert.equal(results.length, 5);
});

test('exit 0 when all current, 1 when one is behind or unpinned, 2 on a registry error', () => {
  const base = { repository: 'library/node', tag: '24', reference: 'node:24', where: ['x:1'] };
  assert.equal(report([{ ...base, state: 'current' }]).code, 0);
  assert.equal(report([{ ...base, state: 'unchecked' }]).code, 0);
  assert.equal(report([{ ...base, state: 'behind', digest: OLD, now: NEW }]).code, 1);
  assert.equal(report([{ ...base, state: 'unpinned' }]).code, 1);
  assert.equal(
    report([
      { ...base, state: 'behind' },
      { ...base, state: 'error', error: 'x' },
    ]).code,
    2,
  );
  assert.match(
    report([{ ...base, state: 'behind', digest: OLD, now: NEW }]).lines[0],
    /^behind {4}node:24: pinned sha256:a+, tag now sha256:b+ \(x:1\)$/,
  );
});

test('the repository as it is: every image found is pinned by digest, and none reaches the network', async () => {
  const files = sourceFiles(repo);
  assert.ok(files.some((f) => f.path === 'infra/docker/service.Dockerfile'));
  assert.ok(files.some((f) => f.path === 'docker-compose.yml'));
  const { fetchImpl } = registry({});
  const results = await checkImages(
    files,
    (path) => readFileSync(`${repo}/${path}`, 'utf8'),
    fetchImpl,
  );
  // node, bun, postgis and redis at least; every one pinned (the fake registry answers 404, so
  // each pinned one is an error here, never unpinned).
  assert.ok(results.length >= 4);
  assert.deepEqual(
    results.filter((r) => r.state === 'unpinned').map((r) => r.reference),
    [],
  );
  assert.ok(results.some((r) => r.repository === 'oven/bun' && r.tag.endsWith('-slim')));
});
