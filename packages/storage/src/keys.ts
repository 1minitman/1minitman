/** S3 and R2 keys are at most 1024 bytes of UTF-8. */
const MAX_KEY_BYTES = 1024;

const hasControlOrBackslash = (key: string) =>
  [...key].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f || char === '\\';
  });

/**
 * Refuses an empty key, a leading slash, `.` or `..` segments, control characters, `\` and text
 * that is not well-formed UTF-16.
 */
export const assertObjectKey = (key: string) => {
  const segments = key.split('/');
  const valid =
    key.length > 0 &&
    // A lone surrogate has no UTF-8 form; `encodeURIComponent` would throw on it while signing.
    !/\p{Surrogate}/u.test(key) &&
    new TextEncoder().encode(key).length <= MAX_KEY_BYTES &&
    !hasControlOrBackslash(key) &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
  if (!valid) throw new Error('invalid object key');
};

/**
 * The endpoint without trailing slashes. A loop, not `/\/+$/`: that pattern backtracks on long
 * runs of `/` (CodeQL js/polynomial-redos).
 */
export const trimTrailingSlashes = (value: string) => {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end -= 1;
  return value.slice(0, end);
};
