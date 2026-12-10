import { describe, expect, test } from 'bun:test';
import {
  BadCursorError,
  decodeCursor,
  encodeCursor,
  patchKind,
  templateProblem,
} from './templates';

// MOD-11-API-04a: the rules of a template edit (rules 5 and 8, GAP-MOD11-17).

describe('patchKind', () => {
  test('required_channels alone is an approval; other fields are direct; both or none refused', () => {
    expect(patchKind({ required_channels: ['email'] })).toBe('approval');
    expect(patchKind({ deep_link: '/x', is_active: false })).toBe('direct');
    expect(patchKind({ required_channels: [], is_active: true })).toBe('mixed');
    expect(patchKind({})).toBe('empty');
    expect(patchKind({ deep_link: undefined })).toBe('empty');
  });
});

describe('templateProblem', () => {
  const base = {
    category_key: 'security',
    channels: ['email', 'push'],
    required_channels: ['email'],
    bypass_quiet_hours: true,
  };

  test('a security template with its required channels among the channels holds', () => {
    expect(templateProblem(base)).toBeNull();
  });

  test('rule 5: a required channel the template does not send on is refused', () => {
    expect(templateProblem({ ...base, required_channels: ['sms'] })).toEqual({
      path: 'required_channels',
      message: 'Required channels must be among the channels; not sent on: sms',
    });
    expect(templateProblem({ ...base, channels: [] })?.path).toBe('channels');
  });

  test('rule 8: only security templates bypass quiet hours', () => {
    expect(templateProblem({ ...base, category_key: 'likes' })).toEqual({
      path: 'bypass_quiet_hours',
      message: 'Only security templates may bypass quiet hours',
    });
    expect(
      templateProblem({ ...base, category_key: 'likes', bypass_quiet_hours: false }),
    ).toBeNull();
  });
});

describe('cursor', () => {
  test('round-trips a code and refuses anything else', () => {
    expect(decodeCursor(encodeCursor('N12'))).toBe('N12');
    expect(() => decodeCursor('not-a-cursor')).toThrow(BadCursorError);
    const foreign = Buffer.from(JSON.stringify({ l: 'flags', v: ['a'] })).toString('base64url');
    expect(() => decodeCursor(foreign)).toThrow('The cursor does not belong to this list');
  });
});
