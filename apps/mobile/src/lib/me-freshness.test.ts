import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// P-1101 (survey P-1097 item 1d): every screen that reads /v1/me shares one freshness window, so
// the answer the session read at start-up is used and one screen mounting cannot fetch it again.
const SRC = join(__dirname, '..');
const READER = 'queryKey: ME_KEY, queryFn: settingsCalls.me';
const FRESH = `${READER}, staleTime: FRESH_ME_MS`;

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sources(path);
    return (name.endsWith('.ts') || name.endsWith('.tsx')) && !name.includes('.test.')
      ? [path]
      : [];
  });

test('every one-line /v1/me reader carries FRESH_ME_MS', () => {
  const stale: string[] = [];
  let readers = 0;
  for (const path of sources(SRC)) {
    const text = readFileSync(path, 'utf8');
    let at = text.indexOf(READER);
    while (at !== -1) {
      readers += 1;
      if (!text.startsWith(FRESH, at)) stale.push(path.slice(SRC.length + 1));
      at = text.indexOf(READER, at + READER.length);
    }
  }
  // A positive control: the scan finds the readers it is meant to check.
  expect(readers).toBeGreaterThan(10);
  expect(stale).toEqual([]);
});
