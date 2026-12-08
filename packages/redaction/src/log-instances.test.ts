import { expect, test } from 'bun:test';
import { REDACTED, redactFields } from './index';

// From the worker's tests (REP-037), kept when its copy of the rule was removed.
test('walks class instances as well as plain objects', () => {
  class VendorReply {
    constructor(
      readonly status: string,
      readonly token: string,
    ) {}
  }
  expect(redactFields({ reply: new VendorReply('ok', 't0ken') })).toEqual({
    reply: { status: 'ok', token: REDACTED },
  });
});
