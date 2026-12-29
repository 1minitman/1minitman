// `pnpm images:check-digests` (P-1224, TRX-998): reports whether each container image pinned by
// digest (P-1125, TRX-899) is behind its tag. Read-only: it never edits a file. It reads every
// `FROM` in infra/docker/*.Dockerfile (resolving `ARG` defaults, as `${BUN_VERSION}`), and every
// `image:` in docker-compose.yml and .github/workflows/*.yml; asks Docker Hub, anonymously, for
// the digest each tag points to now (the multi-platform index, as P-1125 pins it); and prints one
// line per image. Exit 0 when every pin is current, 1 when one is behind or not pinned, 2 when a
// registry could not be read.
//
// Version-update pull requests from Dependabot are off (owner instruction, 25 Nov 2026,
// .github/dependabot.yml). This is what an agent runs instead, on the cadence the owner sets; a
// pin that is behind becomes an ordinary "[needs owner OK]" refresh pull request.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** The media types a tag may resolve to; the index types first, as P-1125 pins the index. */
export const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
];

/** `ARG NAME=value` defaults in a Dockerfile, in order; a later one replaces an earlier one. */
const argDefaults = (lines) => {
  const args = {};
  for (const line of lines) {
    const match = /^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(\S+)\s*$/i.exec(line);
    if (match) args[match[1]] = match[2];
  }
  return args;
};

/** `${NAME}` and `$NAME` replaced by their defaults; an unknown name is left as it is. */
const substitute = (text, args) =>
  text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, a, b) =>
    Object.hasOwn(args, a ?? b) ? args[a ?? b] : whole,
  );

/**
 * An image reference split into registry repository, tag and digest. Docker Hub only: an image
 * with a registry host (a first part with a dot or a port) is returned with `registry` set, so the
 * caller can say it is not checked.
 */
export const parseReference = (reference) => {
  const [name, digest] = reference.split('@');
  const slash = name.indexOf('/');
  const first = slash === -1 ? '' : name.slice(0, slash);
  const registry = /[.:]/.test(first) || first === 'localhost' ? first : undefined;
  const path = registry ? name.slice(slash + 1) : name;
  const colon = path.lastIndexOf(':');
  const repository = colon === -1 ? path : path.slice(0, colon);
  const tag = colon === -1 ? 'latest' : path.slice(colon + 1);
  return {
    reference,
    registry,
    repository: registry || repository.includes('/') ? repository : `library/${repository}`,
    tag,
    digest: digest ?? null,
  };
};

/** The pinned images in one file's text: `{ line, reference }` for each `FROM` or `image:`. */
export const imageReferences = (text, kind) => {
  const lines = text.split('\n');
  const found = [];
  if (kind === 'dockerfile') {
    const args = argDefaults(lines);
    const stages = new Set();
    lines.forEach((line, index) => {
      const match = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
      if (!match) return;
      const reference = substitute(match[1], args);
      // `FROM build` names an earlier stage, not an image.
      if (!stages.has(reference)) found.push({ line: index + 1, reference });
      if (match[2]) stages.add(match[2]);
    });
  } else {
    lines.forEach((line, index) => {
      const match = /^\s*image:\s*['"]?([^'"\s#]+)/.exec(line);
      if (match && !match[1].includes('${{')) found.push({ line: index + 1, reference: match[1] });
    });
  }
  return found;
};

/** The files scanned, repository-relative, with their kind. */
export const sourceFiles = (base = root) => {
  const list = (dir, test) => {
    try {
      return readdirSync(join(base, dir))
        .filter(test)
        .sort()
        .map((name) => `${dir}/${name}`);
    } catch {
      return [];
    }
  };
  return [
    ...list('infra/docker', (name) => name.endsWith('.Dockerfile') || name === 'Dockerfile').map(
      (path) => ({ path, kind: 'dockerfile' }),
    ),
    ...list('.', (name) => /^(docker-)?compose\.ya?ml$/.test(name)).map((path) => ({
      path: path.replace(/^\.\//, ''),
      kind: 'yaml',
    })),
    ...list('.github/workflows', (name) => /\.ya?ml$/.test(name)).map((path) => ({
      path,
      kind: 'yaml',
    })),
  ];
};

/** Docker Hub's digest for a tag now: an anonymous pull token, then a HEAD of the manifest. */
export const currentDigest = async ({ repository, tag }, fetchImpl = fetch) => {
  const auth = await fetchImpl(
    `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repository}:pull`,
  );
  if (!auth.ok) throw new Error(`token for ${repository}: HTTP ${auth.status}`);
  const { token } = await auth.json();
  const head = await fetchImpl(`https://registry-1.docker.io/v2/${repository}/manifests/${tag}`, {
    method: 'HEAD',
    headers: { authorization: `Bearer ${token}`, accept: MANIFEST_TYPES.join(', ') },
  });
  if (!head.ok) throw new Error(`${repository}:${tag}: HTTP ${head.status}`);
  const digest = head.headers.get('docker-content-digest');
  if (!digest) throw new Error(`${repository}:${tag}: no Docker-Content-Digest header`);
  return digest;
};

/**
 * Every pinned image in `files`, checked once per distinct reference. Each result names where it is
 * used and its state: `current`, `behind` (with the tag's digest now), `unpinned` (no digest),
 * `unchecked` (not Docker Hub) or `error`.
 */
export const checkImages = async (files, readText, fetchImpl = fetch) => {
  const uses = new Map();
  for (const { path, kind } of files) {
    for (const { line, reference } of imageReferences(readText(path), kind)) {
      if (!uses.has(reference)) uses.set(reference, []);
      uses.get(reference).push(`${path}:${line}`);
    }
  }
  const results = [];
  for (const [reference, where] of uses) {
    const image = parseReference(reference);
    if (!image.digest) {
      results.push({ ...image, where, state: 'unpinned' });
    } else if (image.registry) {
      results.push({ ...image, where, state: 'unchecked' });
    } else {
      try {
        const now = await currentDigest(image, fetchImpl);
        results.push({ ...image, where, state: now === image.digest ? 'current' : 'behind', now });
      } catch (error) {
        results.push({ ...image, where, state: 'error', error: error.message });
      }
    }
  }
  return results;
};

/** One line per image, and the exit code: 0 all current, 1 behind or unpinned, 2 an error. */
export const report = (results) => {
  const lines = results.map((r) => {
    const name = `${r.repository.replace(/^library\//, '')}:${r.tag}`;
    const at = r.where.join(', ');
    if (r.state === 'current') return `current   ${name} (${at})`;
    if (r.state === 'behind')
      return `behind    ${name}: pinned ${r.digest}, tag now ${r.now} (${at})`;
    if (r.state === 'unpinned') return `unpinned  ${r.reference}: no digest (${at})`;
    if (r.state === 'unchecked') return `unchecked ${r.reference}: not Docker Hub (${at})`;
    return `error     ${name}: ${r.error} (${at})`;
  });
  const code = results.some((r) => r.state === 'error')
    ? 2
    : results.some((r) => r.state === 'behind' || r.state === 'unpinned')
      ? 1
      : 0;
  return { lines, code };
};

const main = async () => {
  const files = sourceFiles();
  const results = await checkImages(files, (path) => readFileSync(join(root, path), 'utf8'));
  const { lines, code } = report(results);
  console.log(lines.join('\n'));
  console.log(
    `images: ${results.length} in ${files.length} files; ${
      code === 0
        ? 'all current'
        : code === 1
          ? 'a pin is behind or missing'
          : 'a registry read failed'
    }`,
  );
  process.exit(code);
};

if (import.meta.url === new URL(process.argv[1], 'file://').href) await main();
