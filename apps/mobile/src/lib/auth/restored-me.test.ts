import { noteFreshMe, onFreshMe, resetFreshMe } from './restored-me';

// P-1101: the session's fresh /v1/me reaches the query cache, even if it came first.
afterEach(resetFreshMe);

const me = { id: 'me-1' } as never;

test('a listener gets each fresh answer with its time', () => {
  const heard = jest.fn();
  onFreshMe(heard);
  noteFreshMe(me, 1000);
  expect(heard).toHaveBeenCalledWith(me, 1000);
});

test('a listener added after the answer still gets it; one removed hears nothing more', () => {
  noteFreshMe(me, 2000);
  const heard = jest.fn();
  const off = onFreshMe(heard);
  expect(heard).toHaveBeenCalledWith(me, 2000);
  off();
  noteFreshMe(me, 3000);
  expect(heard).toHaveBeenCalledTimes(1);
});
