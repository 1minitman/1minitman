import { describe, expect, test } from 'bun:test';
import { createLogger } from '../../../platform/logger';
import { consoleSimSwapSignal, phoneSignInBlocked, simSwapSignalFor } from './sim-swap';

// Unit: the SIM-swap port's stand-ins and the production block (P-0217; GAP-MOD03-77).

const logger = createLogger('error');

describe('the SIM-swap signal (rule 15)', () => {
  test('off is no signal at all; console is a stand-in, never a vendor', () => {
    expect(simSwapSignalFor('off', logger)).toBeUndefined();
    expect(simSwapSignalFor('console', logger)?.vendor).toBeNull();
  });

  test('the console stand-in finds no swap and logs no more than the last two digits', async () => {
    const lines: unknown[] = [];
    const spy = { ...logger, info: (...args: unknown[]) => void lines.push(args) };
    expect(await consoleSimSwapSignal(spy).recentSwap('+2340000123456')).toBe(false);
    expect(JSON.stringify(lines)).toContain('…56');
    expect(JSON.stringify(lines)).not.toContain('123456');
  });

  test('production is blocked without a vendor, whatever the flag', () => {
    expect(phoneSignInBlocked('production', undefined)).toBe(true);
    expect(phoneSignInBlocked('production', consoleSimSwapSignal(logger))).toBe(true);
    expect(
      phoneSignInBlocked('production', { vendor: '', recentSwap: () => Promise.resolve(false) }),
    ).toBe(true);
    expect(
      phoneSignInBlocked('production', { vendor: 'v', recentSwap: () => Promise.resolve(false) }),
    ).toBe(false);
  });

  test.each(['local', 'dev', 'demo', 'staging'])('%s is never blocked', (appEnv) => {
    expect(phoneSignInBlocked(appEnv, undefined)).toBe(false);
    expect(phoneSignInBlocked(appEnv, consoleSimSwapSignal(logger))).toBe(false);
  });
});
