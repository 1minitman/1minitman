import { googleSignInConfig } from './providers';

jest.mock('../env', () => ({
  env: { googleWebClientId: undefined, googleIosClientId: undefined },
}));

describe('googleSignInConfig (GAP-MOD03-105)', () => {
  const web = 'web-1.apps.googleusercontent.com';
  const ios = 'ios-1.apps.googleusercontent.com';

  it('needs the web client id on every platform', () => {
    expect(googleSignInConfig('android', { googleIosClientId: ios })).toBeNull();
    expect(googleSignInConfig('ios', { googleIosClientId: ios })).toBeNull();
  });

  it('on Android, uses the web client id alone', () => {
    expect(googleSignInConfig('android', { googleWebClientId: web })).toEqual({ webClientId: web });
  });

  it('on iOS, also needs the iOS client id', () => {
    expect(googleSignInConfig('ios', { googleWebClientId: web })).toBeNull();
    expect(googleSignInConfig('ios', { googleWebClientId: web, googleIosClientId: ios })).toEqual({
      webClientId: web,
      iosClientId: ios,
    });
  });

  it("reads the build's settings by default: none here, so Google stays hidden", () => {
    expect(googleSignInConfig('android')).toBeNull();
  });
});
