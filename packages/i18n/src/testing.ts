import type { MessageKey } from './index';
import fr from './locales/fr.json';
import pcm from './locales/pcm.json';

// Tests only (P-1083): fr and pcm are empty until native review, so English output alone cannot
// show that a member's locale reaches `translate`. A test may give one of them a string for its
// own length and must undo it (the returned function), so no other test sees it. The catalogues
// are the very objects `translate` reads, so they cannot be rebuilt; instead a key that could
// reach a prototype is refused before anything is written.

const books = new Map<'fr' | 'pcm', Record<string, string>>([
  ['fr', fr as Record<string, string>],
  ['pcm', pcm as Record<string, string>],
]);

/** Puts `text` under `key` in the fr or pcm catalogue; the returned function restores it. */
export const withTestString = (
  locale: 'fr' | 'pcm',
  key: MessageKey,
  text: string,
): (() => void) => {
  // A key is a `MessageKey`, but the guard runs on the plain string as well, before any write.
  const name: string = key;
  if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
    throw new Error(`withTestString: refused key ${JSON.stringify(name)}`);
  }
  const book = books.get(locale);
  if (!book) throw new Error(`withTestString: unknown locale ${JSON.stringify(locale)}`);
  const had = Object.hasOwn(book, name);
  const before = had ? book[name] : undefined;
  Object.defineProperty(book, name, {
    value: text,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return () => {
    if (had)
      Object.defineProperty(book, name, {
        value: before,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    else Reflect.deleteProperty(book, name);
  };
};
