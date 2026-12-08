import { describe, expect, it } from 'vitest';
import { readUserAgent } from './user-agent';

const UA = {
  chromeMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  safariMac:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  safariIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  chromeIphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1',
  edgeWindows:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  chromeAndroid:
    'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  safariIpad:
    'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
};

describe('readUserAgent', () => {
  it('names the browser and the system an admin would recognise', () => {
    expect(readUserAgent(UA.chromeMac)).toEqual({ browser: 'Chrome', system: 'macOS' });
    expect(readUserAgent(UA.safariMac)).toEqual({ browser: 'Safari', system: 'macOS' });
    expect(readUserAgent(UA.safariIphone)).toEqual({ browser: 'Safari', system: 'iPhone' });
    expect(readUserAgent(UA.chromeIphone)).toEqual({ browser: 'Chrome', system: 'iPhone' });
    expect(readUserAgent(UA.edgeWindows)).toEqual({ browser: 'Edge', system: 'Windows' });
    expect(readUserAgent(UA.firefoxLinux)).toEqual({ browser: 'Firefox', system: 'Linux' });
    expect(readUserAgent(UA.chromeAndroid)).toEqual({ browser: 'Chrome', system: 'Android' });
    expect(readUserAgent(UA.safariIpad)).toEqual({ browser: 'Safari', system: 'iPad' });
  });

  it('does not guess: nothing, or a text it cannot read, is unknown', () => {
    expect(readUserAgent(null)).toBeUndefined();
    expect(readUserAgent('')).toBeUndefined();
    expect(readUserAgent('curl/8.7.1')).toBeUndefined();
    expect(readUserAgent('Mozilla/5.0 (Windows NT 10.0)')).toBeUndefined();
  });
});
