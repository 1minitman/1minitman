import { GroupMessageRow } from '@/components/groups/group-message-row';
import { MessageRow } from './message-row';

// P-1103 (survey P-1097 item 2a): the message rows are memoised, so a thread or room that
// re-renders (a new message, typing, a read receipt) redraws only the rows whose props changed.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
// The audio module binds to native code; these tests never play anything.
jest.mock('expo-audio', () => ({ useAudioPlayer: jest.fn(), useAudioPlayerStatus: jest.fn() }));

test('MessageRow and GroupMessageRow are memo components', () => {
  const memo = Symbol.for('react.memo');
  expect((MessageRow as unknown as { $$typeof: symbol }).$$typeof).toBe(memo);
  expect((GroupMessageRow as unknown as { $$typeof: symbol }).$$typeof).toBe(memo);
});
