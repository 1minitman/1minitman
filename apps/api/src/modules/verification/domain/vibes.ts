import { VIBES_MAX } from '@1minitman/contracts';

// B7 suggestions (TRX-070): no vendor; the bio is matched against each active tag's aliases and
// slug as whole words or phrases, case and punctuation ignored. At most `VIBES_MAX` (10), in the
// order given (the store passes the most popular first). Pure.

/** Lower case, letters and digits only, single spaces, padded so phrases match as whole words. */
const words = (text: string): string =>
  ` ${text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

export const suggestVibes = (
  bio: string,
  tags: readonly { id: number; slug: string; aliases: readonly string[] }[],
): number[] => {
  const text = words(bio);
  if (text.trim() === '') return [];
  const found: number[] = [];
  for (const tag of tags) {
    const phrases = [tag.slug.replace(/-/g, ' '), ...tag.aliases]
      .map((phrase) => words(phrase))
      .filter((phrase) => phrase.trim() !== '');
    if (phrases.some((phrase) => text.includes(phrase))) found.push(tag.id);
    if (found.length === VIBES_MAX) break;
  }
  return found;
};
