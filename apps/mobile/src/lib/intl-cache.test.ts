import { rowTime } from './chats';

// P-1103 (survey P-1097 item 2b): a chat row's time no longer builds a formatter per call.
test('rowTime reuses its formatters', () => {
  const made = jest.spyOn(Intl, 'DateTimeFormat');
  const now = Date.parse('2026-12-21T12:00:00.000Z');
  for (let i = 0; i < 100; i += 1) {
    rowTime(new Date(now - i * 3_600_000).toISOString(), now, 'en');
  }
  console.log(
    `P1103-MEASURE Intl.DateTimeFormat built for 100 row times: ${made.mock.calls.length}`,
  );
  expect(made.mock.calls.length).toBeLessThanOrEqual(3);
  made.mockRestore();
});
