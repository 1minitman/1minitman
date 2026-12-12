// Sends one test push to one Expo token (MOD-11-API-02; GAP-MOD11-10). The owner runs it once a
// development build shows its token:
//
//   pnpm --filter @1minitman/worker push:test 'ExponentPushToken[…]'
//
// EXPO_PUSH_ACCESS_TOKEN is sent when set (Expo's enhanced push security); nothing else is read.
import { runPushTestCommand } from '../notifications/push-test';

const { code, line } = await runPushTestCommand(process.argv.slice(2), process.env);
console.log(line);
process.exit(code);
