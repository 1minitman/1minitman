import { uuidv7 } from './id';

const bytes = (value: number) => (count: number) => new Uint8Array(count).fill(value);

describe('uuidv7', () => {
  it('is a version 7 UUID of the RFC variant', () => {
    expect(uuidv7()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('starts with the time in milliseconds, so ids sort by when they were made', () => {
    const at = Date.UTC(2026, 11, 7, 6, 0, 0);
    const id = uuidv7(at, bytes(0xff));
    expect(parseInt(id.replace(/-/g, '').slice(0, 12), 16)).toBe(at);
    expect(uuidv7(at, bytes(0xff)) < uuidv7(at + 1, bytes(0x00))).toBe(true);
  });

  it('keeps the version and variant bits whatever the random bytes are', () => {
    expect(uuidv7(0, bytes(0xff))).toBe('00000000-0000-7fff-bfff-ffffffffffff');
    expect(uuidv7(0, bytes(0x00))).toBe('00000000-0000-7000-8000-000000000000');
  });

  it('does not repeat', () => {
    const ids = new Set(Array.from({ length: 200 }, () => uuidv7()));
    expect(ids.size).toBe(200);
  });
});
