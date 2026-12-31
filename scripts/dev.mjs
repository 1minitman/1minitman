#!/usr/bin/env node
// `pnpm dev`: one command for local development.
//   1. makes sure .env.development exists
//   2. starts PostgreSQL + Redis (docker compose) and waits until they are healthy
//   3. applies pending database migrations, then the database roles and local login users, and
//      seeds the placeholder legal documents (local only)
//   4. starts every app side by side in Turborepo's terminal UI:
//      API, worker, admin console, billing web app, website and Metro (member app)
//
//   pnpm dev                    everything
//   pnpm dev --core             API + admin + website + Metro
//   pnpm dev --only api,admin   pick apps: api, worker, admin, web, site, mobile
//   pnpm dev --skip-services    do not touch docker (you run the database yourself)
//   pnpm dev --media            also a local S3 store for media (P-1294; `pnpm dev:media`):
//                               SeaweedFS on this machine, its buckets, and R2_* set to it
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import {
  bucketCommands,
  DEV_MEDIA_BUCKETS,
  mediaEndpoint,
  mediaEnv,
  mediaPort,
  mediaStackRefusal,
  missingBuckets,
} from './dev-media.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const APPS = ['api', 'worker', 'admin', 'web', 'site', 'mobile'];
const CORE = ['api', 'admin', 'site', 'mobile'];
const selected =
  option('--only')
    ?.split(',')
    .map((name) => name.trim()) ?? (flag('--core') ? CORE : APPS);
const unknown = selected.filter((name) => !APPS.includes(name));
if (unknown.length > 0) {
  console.error(`Unknown app: ${unknown.join(', ')}. Choose from: ${APPS.join(', ')}`);
  process.exit(1);
}

const say = (message) => console.log(`\x1b[1m[dev]\x1b[0m ${message}`);
const run = (command, commandArgs, { quiet = false, env = process.env } = {}) =>
  spawnSync(command, commandArgs, { cwd: root, stdio: quiet ? 'ignore' : 'inherit', env });
const fail = (message) => {
  console.error(`\x1b[1m[dev]\x1b[0m ${message}`);
  process.exit(1);
};

// 0. Node version: Astro, Vite and Expo all refuse older runtimes, each with its own cryptic error.
const [major, minor, patch] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && (minor < 23 || (minor === 23 && patch < 4)))) {
  fail(
    `Node ${process.versions.node} is too old; this project needs Node 24 (22.23.4 at the least).\n` +
      '      Run `nvm install && nvm use` in this folder (it reads .nvmrc), then `pnpm dev` again.',
  );
}

// 1. Environment file
if (!existsSync(`${root}/.env.development`)) {
  copyFileSync(`${root}/.env.example`, `${root}/.env.development`);
  say('Created .env.development from .env.example (local defaults work as they are).');
}

// 1b. Local media store (P-1294): the guard runs before docker is touched. The apps read
// .env.development through Bun's --env-file, which never replaces a variable the process already
// has, so the R2_* values below reach them over the file's.
const media = flag('--media');
let appEnv = process.env;
if (media) {
  if (flag('--skip-services')) fail('--media starts the local services; drop --skip-services.');
  const sources = {
    fileEnv: parseEnv(readFileSync(`${root}/.env.development`, 'utf8')),
    processEnv: process.env,
  };
  const refusal = mediaStackRefusal(sources);
  if (refusal) fail(`Refused to start the local media store. ${refusal}`);
  const port = mediaPort(sources);
  appEnv = { ...process.env, ...mediaEnv(port) };
  // docker compose reads the process environment (and a root .env), not .env.development.
  appEnv.SEAWEEDFS_S3_PORT = String(port);
}

// 2 + 3. Services and schema: needed by the API and the worker only (and always with --media).
const needsServices = media || selected.some((name) => name === 'api' || name === 'worker');
if (needsServices && !flag('--skip-services')) {
  if (run('docker', ['info'], { quiet: true }).status !== 0) {
    fail('Docker is not running. Start Docker Desktop, then run `pnpm dev` again.');
  }
  if (media) {
    say('Starting PostgreSQL, Redis and the local media store (SeaweedFS)…');
    const up = ['compose', '--profile', 'media', 'up', '-d', '--wait'];
    if (run('docker', up, { env: appEnv }).status !== 0) {
      fail(
        `Could not start the local services. Is another program using port 5432, 6379 or ${appEnv.SEAWEEDFS_S3_PORT}?`,
      );
    }
    say('Creating the media buckets…');
    // The store's own shell, inside its container; it reports an existing bucket and keeps it.
    const shell = spawnSync(
      'docker',
      ['compose', '--profile', 'media', 'exec', '-T', 'seaweedfs', 'weed', 'shell'],
      { cwd: root, env: appEnv, input: bucketCommands(), encoding: 'utf8' },
    );
    const missing = shell.status === 0 ? missingBuckets(shell.stdout) : ['(weed shell failed)'];
    if (missing.length > 0) {
      fail(`Could not create the media buckets: ${missing.join(', ')}. ${shell.stderr ?? ''}`);
    }
    say(`Media store ${mediaEndpoint(appEnv.SEAWEEDFS_S3_PORT)} (this machine only); buckets:`);
    say(`  ${Object.values(DEV_MEDIA_BUCKETS).join(', ')}`);
  } else {
    say('Starting PostgreSQL and Redis…');
    if (run('docker', ['compose', 'up', '-d', '--wait']).status !== 0) {
      fail('Could not start the local services. Is another program using port 5432 or 6379?');
    }
  }
  say('Applying database migrations…');
  if (run('pnpm', ['--silent', 'db:migrate']).status !== 0)
    fail('Migrations failed. See the error above.');
  // Grants follow the schema (a migration can revoke EXECUTE from PUBLIC), and on a new or reset
  // database this step creates the local login users the API and the worker connect as.
  say('Applying database roles…');
  if (run('pnpm', ['--silent', 'db:roles']).status !== 0)
    fail('Database roles failed. See the error above.');
  // Placeholder Terms, Privacy and Guidelines (draft 0.9) for sign-up; refused off this machine.
  say('Seeding the legal placeholders…');
  if (run('pnpm', ['--silent', 'db:seed:legal-drafts']).status !== 0)
    fail('The legal placeholder seed failed. See the error above.');
}

// 4. Apps
say(`Starting: ${selected.join(', ')}`);
say(
  'API http://localhost:4000 (docs: /docs) · admin :5173 · web :5174 · website :4321 · Metro :8081',
);
const turbo = (apps, ui) =>
  spawn(
    'pnpm',
    [
      'exec',
      'turbo',
      'run',
      'dev',
      `--ui=${ui}`,
      ...apps.flatMap((name) => ['--filter', `@1minitman/${name}`]),
    ],
    // With --media, the R2_* settings of the local store (passed through: turbo.json `dev`).
    { cwd: root, stdio: 'inherit', env: appEnv },
  );

// Metro is interactive (press i / a / r), which needs Turborepo's terminal UI and a real terminal.
// When output is piped (CI, scripts) fall back to plain logs and run Metro without key handling.
const children = [];
if (process.stdout.isTTY) {
  children.push(turbo(selected, 'tui'));
} else {
  const others = selected.filter((name) => name !== 'mobile');
  if (others.length > 0) children.push(turbo(others, 'stream'));
  if (selected.includes('mobile')) {
    children.push(
      spawn('pnpm', ['--filter', '@1minitman/mobile', 'dev'], {
        cwd: root,
        stdio: ['ignore', 'inherit', 'inherit'],
        env: { ...process.env, CI: '1' },
      }),
    );
  }
}
const stop = (signal) => children.forEach((child) => child.kill(signal));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
for (const child of children) {
  child.on('exit', (code) => {
    stop('SIGTERM');
    process.exit(code ?? 0);
  });
}
