// P-1199 (TRX-973): text in `fg-3` is held to the places where it reads. Light `fg-3` (n500) is
// 4.75:1 on `bg`, but 4.43:1 on `surface` and 4.05:1 on `sunken`, under STD-04's 4.5:1 for text
// (the P-1182 triage). Whether a use sits on `surface` or `sunken` cannot be read from one line,
// so every text use of `fg-3` is listed here, by file, with the background it was checked on.
// A new use fails until it is checked and listed; a use that goes away fails until the list
// follows. Changing the token's colour is the owner's call, not this check's.
import { readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';

/** The background each listed use was checked on. */
export const BACKGROUND = {
  bg: 'on `bg` (light 4.75:1)',
  paper: 'on the e-mail card, paper (#FFFFFF, light 4.75:1)',
  graphic: 'an icon or glyph, not text: WCAG 1.4.11 asks 3:1, met on every surface',
  name: 'the token named as a word (a swatch label), not a colour use',
};

/**
 * Every file that uses `fg-3` for text today: how many uses, on what, and why it passes.
 * `open` marks a use that does not pass in one state; it is listed so the check holds the line
 * while the follow-up is with the lane that owns the file.
 */
export const ALLOWED = {
  'apps/admin/src/design/foundations.tsx': {
    uses: 1,
    on: 'name',
    why: 'the A01 colour swatch list',
  },
  'apps/web/src/auth/provider-buttons.tsx': {
    uses: 1,
    on: 'bg',
    why: 'the "or" divider, sign-in page',
  },
  'apps/web/src/billing/badge-card.tsx': { uses: 1, on: 'bg', why: 'price-at-checkout note, home' },
  'apps/mobile/src/app/(auth)/locked.tsx': { uses: 1, on: 'bg', why: 'lockout caption' },
  'apps/mobile/src/app/(auth)/reset/code.tsx': {
    uses: 2,
    on: 'bg',
    why: 'resend countdown and "code incomplete" caption, outside the surface box',
  },
  'apps/mobile/src/app/(auth)/sign-in.tsx': { uses: 2, on: 'bg', why: 'captions under the form' },
  'apps/mobile/src/app/(auth)/verify-code.tsx': {
    uses: 2,
    on: 'bg',
    why: 'resend countdown and "code incomplete" caption, outside the surface box',
  },
  'apps/mobile/src/app/(tabs)/_layout.tsx': {
    uses: 1,
    on: 'bg',
    why: 'inactive tab tint, labels and icons; the tab bar is `bg`',
  },
  'apps/mobile/src/app/help/index.tsx': { uses: 1, on: 'bg', why: 'search placeholder' },
  'apps/mobile/src/app/profile/edit.tsx': {
    uses: 1,
    on: 'graphic',
    why: 'row chevron, hidden from AT',
  },
  'apps/mobile/src/app/settings/index.tsx': {
    uses: 1,
    on: 'graphic',
    why: 'row chevron, hidden from AT',
  },
  'apps/mobile/src/app/settings/security/index.tsx': {
    uses: 1,
    on: 'graphic',
    why: 'row chevron, hidden from AT',
  },
  'apps/mobile/src/components/entry/splash.tsx': { uses: 1, on: 'bg', why: 'splash line' },
  'apps/mobile/src/components/entry/start-failed.tsx': { uses: 1, on: 'bg', why: 'error detail' },
  'apps/mobile/src/components/menu/menu-drawer.tsx': {
    uses: 1,
    on: 'bg',
    why: 'version line, drawer is `bg`',
  },
  'apps/mobile/src/components/menu/menu-parts.tsx': {
    uses: 2,
    on: 'bg',
    why: 'section label and row count on the `bg` drawer',
    open: 'the row count is on `sunken` while the row is pressed (`active:bg-sunken`), 4.05:1; reported by P-1199',
  },
  'apps/mobile/src/components/sign-up/password-screen.tsx': {
    uses: 1,
    on: 'graphic',
    why: 'unmet-rule circle icon; the rule text is `fg-2`',
  },
  'apps/mobile/src/components/standing/appeal-form.tsx': {
    uses: 1,
    on: 'bg',
    why: 'field placeholder',
  },
  'apps/mobile/src/components/welcome/countdown-ring.tsx': {
    uses: 1,
    on: 'bg',
    why: 'ring caption',
  },
  'apps/mobile/src/components/welcome/sign-up-start.tsx': {
    uses: 1,
    on: 'bg',
    why: 'terms line, below the surface box',
  },
  'packages/messaging/src/email-layout.ts': {
    uses: 3,
    on: 'paper',
    why: 'note, footer and address lines inside the white card',
  },
  'packages/ui-native/src/text-field.tsx': {
    uses: 1,
    on: 'bg',
    why: 'placeholder; the field is `bg`',
  },
  'packages/ui-web/src/components/data-table.tsx': {
    uses: 1,
    on: 'graphic',
    why: 'unsorted sort icon',
  },
  'packages/ui-web/src/components/input.tsx': {
    uses: 1,
    on: 'bg',
    why: 'placeholder; the frame is `bg` (a disabled frame is `sunken`, exempt under 1.4.3)',
  },
};

// A class that colours text or SVG text with fg-3, with any variants (placeholder:, hover:,
// md:, dark:) but not a background, border, ring or outline: `text-fg-3`, `fill-fg-3`,
// `placeholder:text-fg-3`. Also the token by name as a string (`useThemeColor('fg-3')`,
// `light['fg-3']`) and the CSS variable (`var(--fg-3)`).
const CLASS_USE = /(?<![\w-])(?:[\w-]+:)*(?:text|fill|stroke|caret|decoration)-fg-3(?![\w-])/g;
const NAME_USE = /(['"`])fg-3\1/g;
const VAR_USE = /--fg-3(?![\w-])/g;

/** Whether a source line is only a comment (`//`, ` * `, `/*`, `{/*`). */
const isComment = (line) => /^\s*(?:\/\/|\/\*|\*|\{\s*\/\*)/.test(line);

/** The text uses of fg-3 in one source, as `{ line, match }`. */
export function fg3TextUses(source) {
  const uses = [];
  source.split('\n').forEach((line, index) => {
    if (isComment(line)) return;
    for (const pattern of [CLASS_USE, NAME_USE, VAR_USE]) {
      for (const [match] of line.matchAll(pattern)) uses.push({ line: index + 1, match });
    }
  });
  return uses;
}

const EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.mjs', '.js', '.jsx', '.astro', '.css']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'generated', '__tests__', '.astro']);
const isTest = (name) => /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(name);

const sources = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) ? [] : sources(path);
    return EXTENSIONS.has(extname(entry.name)) && !isTest(entry.name) ? [path] : [];
  });

/** Every workspace's `src` folder under the repository root. */
const roots = (root) =>
  ['apps', 'packages'].flatMap((group) =>
    readdirSync(join(root, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, group, entry.name, 'src'))
      .filter((dir) => {
        try {
          return readdirSync(dir) && true;
        } catch {
          return false;
        }
      }),
  );

/** The fg-3 text uses per file (repository-relative, `/` separated) under `root`. */
export function scanFg3(root) {
  const found = {};
  for (const file of roots(root).flatMap(sources)) {
    const uses = fg3TextUses(readFileSync(file, 'utf8'));
    if (uses.length > 0) found[relative(root, file).split(sep).join('/')] = uses;
  }
  return found;
}

/** The problems of a scan against the list, one line each; empty when they agree. */
export function fg3Problems(found, allowed = ALLOWED) {
  const problems = [];
  for (const [file, uses] of Object.entries(found)) {
    const entry = allowed[file];
    const where = uses.map((use) => `${file}:${use.line} ${use.match}`).join(', ');
    if (!entry) {
      problems.push(
        `${where}: fg-3 text not on the list. Light fg-3 is under 4.5:1 on surface and sunken; check the background, then add it to ALLOWED in packages/tokens/fg3-text.mjs (or use fg-2).`,
      );
    } else if (entry.uses !== uses.length) {
      problems.push(
        `${file}: ${uses.length} fg-3 text uses, the list says ${entry.uses} (${where}). Check the new or removed use's background and update ALLOWED.`,
      );
    }
  }
  for (const file of Object.keys(allowed)) {
    if (!found[file])
      problems.push(`${file}: listed in ALLOWED but has no fg-3 text use now; remove it.`);
  }
  return problems;
}
