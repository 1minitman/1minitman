import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { stubConfig } from './config-stub';

// Every built page, loaded in a real browser under the site's Content-Security-Policy: the
// browser, not the build scan, has the last word on whether a page breaks the policy.
const dist = fileURLToPath(new URL('../dist', import.meta.url));

const htmlFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(path);
    return entry.name.endsWith('.html') ? [path] : [];
  });

/** dist/fr/index.html → /fr/, dist/404.html → /404 */
const routes = htmlFiles(dist).map((file) => {
  const path = `/${relative(dist, file).split(sep).join('/')}`;
  return path.endsWith('/index.html')
    ? path.slice(0, -'index.html'.length)
    : path.slice(0, -'.html'.length);
});

for (const route of routes) {
  test(`no policy violation or script error on ${route}`, async ({ page }) => {
    const problems: string[] = [];
    page.on('console', (message) => {
      // A not-found page logs its own 404 status; that is not a policy problem.
      if (message.type() === 'error' && !message.text().includes('status of 404')) {
        problems.push(message.text());
      }
    });
    page.on('pageerror', (error) => problems.push(error.message));
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        console.error(`policy violation: ${event.violatedDirective} ${event.blockedURI}`);
      });
    });
    await stubConfig(page);
    await page.goto(route);
    await page.evaluate(() => document.fonts.ready);
    await expect(page.locator('h1')).toBeVisible();
    expect(problems).toEqual([]);
  });
}
