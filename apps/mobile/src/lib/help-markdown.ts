/**
 * H1A's article body (P-0718): a small, safe subset of Markdown, parsed here rather than by a
 * general renderer (coordinator, 20 Dec 2026):
 *
 * - raw HTML is never rendered: tags are dropped, and `<script>` / `<style>` blocks with what is
 *   inside them;
 * - images are dropped (no host is trusted for them yet);
 * - a link opens only when it is `https:`, or an app screen on the allowlist below; anything else
 *   (`javascript:`, `http:`, an unknown screen) is plain text.
 *
 * Blocks: `#`–`###` headings, `-` / `*` / `1.` list items, paragraphs. Inline: `**bold**` and
 * `[text](target)`.
 */

export type LinkTarget = { kind: 'web'; href: string } | { kind: 'app'; route: string };

/**
 * The screens an article may send the member to: the codes the A27 editor uses (`cta_deep_link`,
 * e.g. `B0-Get-Badge`) and app links, mapped to built routes. A code whose screen is not built is
 * not here, so its link is text and its button hidden.
 */
export const SCREEN_ROUTES: Readonly<Record<string, string>> = {
  D1: '/specs',
  D7: '/likes',
  D14: '/me',
  D17: '/settings',
  PM1: '/profile/edit',
  H1: '/help',
};

/** The screen code of a target: `D17`, `D17-Settings`, `oneminitman://D17`; else null. */
const screenCodeOf = (target: string): string | null => {
  const bare = target.startsWith('oneminitman://') ? target.slice('oneminitman://'.length) : target;
  const match = /^([A-Z]{1,3}\d{1,3}[A-Z]?)(?:-[A-Za-z0-9-]*)?\/?$/.exec(bare);
  return match?.[1] ?? null;
};

/** Where a link may go, or null when it must stay text. */
export const linkTargetOf = (target: string): LinkTarget | null => {
  const trimmed = target.trim();
  if (/^https:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol === 'https:' && url.host) return { kind: 'web', href: url.href };
    } catch {
      return null;
    }
    return null;
  }
  const code = screenCodeOf(trimmed);
  const route = code ? SCREEN_ROUTES[code] : undefined;
  return route ? { kind: 'app', route } : null;
};

export interface Span {
  text: string;
  bold?: boolean;
  link?: LinkTarget;
}

export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3; spans: Span[] }
  | { kind: 'item'; ordered: boolean; spans: Span[] }
  | { kind: 'paragraph'; spans: Span[] };

/**
 * The text with raw HTML removed: `<script>` and `<style>` blocks with what is inside them,
 * comments, and every other tag as a tag. A linear scan, not a backtracking pattern.
 */
export const stripHtml = (markdown: string): string => {
  let out = '';
  let at = 0;
  const lower = markdown.toLowerCase();
  while (at < markdown.length) {
    const open = markdown.indexOf('<', at);
    if (open === -1) {
      out += markdown.slice(at);
      break;
    }
    out += markdown.slice(at, open);
    if (lower.startsWith('<!--', open)) {
      const end = markdown.indexOf('-->', open + 4);
      at = end === -1 ? markdown.length : end + 3;
      continue;
    }
    const block = /^<(script|style)\b/.exec(lower.slice(open, open + 8))?.[1];
    if (block) {
      const close = lower.indexOf(`</${block}`, open);
      const end = close === -1 ? -1 : markdown.indexOf('>', close);
      at = end === -1 ? markdown.length : end + 1;
      continue;
    }
    // A tag starts with a letter or `/`; anything else is a plain "<".
    if (/[a-z/]/.test(lower[open + 1] ?? '')) {
      const end = markdown.indexOf('>', open);
      at = end === -1 ? markdown.length : end + 1;
      continue;
    }
    out += '<';
    at = open + 1;
  }
  return out;
};

/** Inline Markdown: images dropped, links checked, `**bold**`. */
export const spansOf = (line: string): Span[] => {
  const spans: Span[] = [];
  const text = line.replace(/!\[[^\]]*\]\((?:[^()]|\([^()]*\))*\)/g, '');
  // A target may hold one level of parentheses (`javascript:alert(1)` is read whole, then refused).
  const pattern = /\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|\*\*([^*]+)\*\*/g;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index! > at) spans.push({ text: text.slice(at, match.index) });
    if (match[1] !== undefined) {
      const link = linkTargetOf(match[2]!);
      spans.push(link ? { text: match[1], link } : { text: match[1] });
    } else {
      spans.push({ text: match[3]!, bold: true });
    }
    at = match.index! + match[0].length;
  }
  if (at < text.length) spans.push({ text: text.slice(at) });
  return spans.filter((span) => span.text.length > 0);
};

/** The article body as blocks; empty input gives none. */
export const parseMarkdown = (markdown: string | null): Block[] => {
  if (!markdown) return [];
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    const text = paragraph.join(' ').trim();
    if (text) blocks.push({ kind: 'paragraph', spans: spansOf(text) });
    paragraph = [];
  };
  for (const raw of stripHtml(markdown).split(/\r?\n/)) {
    const line = raw.trim();
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    const item = /^(?:([-*])|(\d+)\.)\s+(.*)$/.exec(line);
    if (!line) {
      flush();
    } else if (heading) {
      flush();
      blocks.push({
        kind: 'heading',
        level: heading[1]!.length as 1 | 2 | 3,
        spans: spansOf(heading[2]!),
      });
    } else if (item) {
      flush();
      blocks.push({ kind: 'item', ordered: item[2] !== undefined, spans: spansOf(item[3]!) });
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return blocks.filter((block) => block.spans.length > 0);
};
