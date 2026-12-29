import { avatar, avatarOf, photoCacheKey, photoUri } from './photo';
import { deckPhoto, nextDeckPhotos, DECK_PREFETCH } from './discovery';

// P-1104 (survey P-1097 items 3a, 3b, 3c): the size the screen shows, else the photo itself.
jest.mock('./sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
const SIZES = { avatar: 'https://m.test/a.webp', card: 'https://m.test/c.webp', full: null };
const ID = '0190f0f0-0000-7000-8000-0000000000aa';

test('a named size when the API has it, else the photo URL, else nothing', () => {
  expect(photoUri('https://m.test/o.webp', SIZES, 'card')).toBe(SIZES.card);
  expect(photoUri('https://m.test/o.webp', SIZES, 'full')).toBe('https://m.test/o.webp');
  expect(photoUri('https://m.test/o.webp', null, 'avatar')).toBe('https://m.test/o.webp');
  expect(photoUri(null, undefined, 'avatar')).toBeNull();
});

test('the cache key is the media id and the size loaded, and absent without an id', () => {
  expect(photoCacheKey(ID, SIZES, 'avatar')).toBe(`${ID}:avatar`);
  expect(photoCacheKey(ID, SIZES, 'full')).toBe(`${ID}:original`);
  expect(photoCacheKey(null, SIZES, 'avatar')).toBeUndefined();
});

test('a circle gets the avatar size with its key; no photo, no image', () => {
  expect(avatar('https://m.test/o.webp', SIZES, ID)).toEqual({
    uri: SIZES.avatar,
    cacheKey: `${ID}:avatar`,
  });
  expect(avatarOf({ photo_url: 'https://m.test/o.webp' })).toEqual({
    uri: 'https://m.test/o.webp',
  });
  expect(avatarOf({ photo_url: null, photo_variants: null })).toBeNull();
});

test('the deck shows and prefetches the card size of the next two cards, skipping none-photos', () => {
  const card = (n: number, sized: boolean) => ({
    photo_url: `https://m.test/${n}.webp`,
    photo_variants: sized
      ? { avatar: null, card: `https://m.test/${n}-card.webp`, full: null }
      : null,
  });
  expect(deckPhoto(card(1, true))).toBe('https://m.test/1-card.webp');
  expect(DECK_PREFETCH).toBe(2);
  expect(
    nextDeckPhotos([
      card(1, true),
      card(2, true),
      { photo_url: null, photo_variants: null },
      card(4, false),
    ]),
  ).toEqual(['https://m.test/2-card.webp']);
  expect(nextDeckPhotos([card(1, true), card(2, false), card(3, true), card(4, true)])).toEqual([
    'https://m.test/2.webp',
    'https://m.test/3-card.webp',
  ]);
});
