import fr from './locales/fr.json';
import pcm from './locales/pcm.json';

// Tests only (P-1083): fr and pcm are empty until native review, so English output alone cannot
// show that a member's locale reaches `translate`. A test may give one of them a string for its
// own length and must undo it (the returned function), so no other test sees it. The catalogues
// are the very objects `translate` reads.

const books: Record<'fr' | 'pcm', Record<string, string>> = {
  fr: fr as Record<string, string>,
  pcm: pcm as Record<string, string>,
};

/** Puts `text` under `key` in the fr or pcm catalogue; the returned function restores it. */
export const withTestString = (locale: 'fr' | 'pcm', key: string, text: string): (() => void) => {
  const book = books[locale];
  const had = Object.hasOwn(book, key);
  const before = book[key];
  book[key] = text;
  return () => {
    if (had) book[key] = before as string;
    else delete book[key];
  };
};
