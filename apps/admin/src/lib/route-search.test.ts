import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { memberSearch } from './members';
import { reportSearch } from './reports';
import { validSearch } from './route-search';

// P-0830 (TRX-604; coordinator, 22 Dec 2026): every page reads its URL search through its own
// validator again, so a stray or bad parameter the router still holds never reaches the API.

const SRC = join(__dirname, '..');

/** Every source file under src, as text, by its path from src. */
const sources = (dir = SRC, base = ''): [string, string][] =>
  readdirSync(join(dir), { withFileTypes: true }).flatMap((entry) => {
    const path = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return sources(join(dir, entry.name), path);
    return entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')
      ? [[path, readFileSync(join(dir, entry.name), 'utf8')] as [string, string]]
      : [];
  });

describe('route search (P-0830)', () => {
  it('a route with a validator reads its search only through useValidSearch', () => {
    const routes = sources().filter(([path]) => path.startsWith('routes/'));
    const validated = routes.filter(([, text]) => text.includes('validateSearch'));
    // The guard is only worth something while there are pages to guard.
    expect(validated.length).toBeGreaterThan(20);
    for (const [path, text] of validated) {
      expect({ path, direct: text.includes('Route.useSearch(') }).toEqual({ path, direct: false });
      expect({ path, hook: text.includes('useValidSearch(Route)') }).toEqual({ path, hook: true });
    }
  });

  it('nothing else reads the router’s search directly', () => {
    // Plain string checks (no regular expression), as the coordinator asked.
    const direct = sources()
      .filter(([path]) => path !== 'lib/route-search.ts' && !path.endsWith('.test.ts'))
      .filter(([, text]) => text.includes('.useSearch(') || text.includes('useSearch({'))
      .map(([path]) => path);
    expect(direct).toEqual([]);
  });

  it('a stray key and a bad value are dropped; what the validator accepts is kept', () => {
    const held = { status: 'open', severity: 9, sort: 'created_at:desc', junk: 'x', next: '/y' };
    expect(validSearch(reportSearch, held)).toEqual({ status: 'open' });
    expect(validSearch(memberSearch, { q: 'ada', zzz: 1 })).not.toHaveProperty('zzz');
    // Nothing held is no search at all.
    expect(validSearch(reportSearch, undefined)).toEqual({});
  });
});
