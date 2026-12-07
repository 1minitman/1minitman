import { fillMessage } from './format';

describe('fillMessage', () => {
  it('fills each named place, as text', () => {
    expect(fillMessage('Wait {seconds} seconds, {name}.', { seconds: 30, name: 'now' })).toBe(
      'Wait 30 seconds, now.',
    );
  });

  it('leaves a place with no value as written, never "undefined"', () => {
    expect(fillMessage('Reference {request_id}.', {})).toBe('Reference {request_id}.');
    expect(fillMessage('No places here.', { request_id: 'x' })).toBe('No places here.');
  });
});
