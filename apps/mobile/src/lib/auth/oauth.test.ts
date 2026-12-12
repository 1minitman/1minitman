import { createOAuthCalls, oauthCalls } from './oauth';
import { unsignedApi } from './session';

jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  getItemAsync: jest.fn(() => Promise.resolve(null)),
  setItemAsync: jest.fn(() => Promise.resolve()),
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

// MOD-03-MOB-04: the Google and Apple calls before a session exists, on a stand-in `POST`.
const AT = '2026-12-12T10:00:00.000Z';
const LATER = '2026-12-12T10:15:00.000Z';
const DEVICE = { device_id: '0190f0f0-0000-7000-8000-000000000001', device: { model: 'iPhone' } };
const TOKEN = { idToken: 'id-token-1', nonce: 'n'.repeat(64) };
const SIGNED_IN = {
  status: 'signed_in',
  token_type: 'Bearer',
  access_token: 'access-1',
  access_token_expires_at: AT,
  refresh_token: 'refresh-1',
  refresh_token_expires_at: LATER,
  account_status: 'active',
  onboarding_step: null,
  new_device: false,
};
const CONFIRM = {
  status: 'device_confirmation_required',
  pending_token: 'pending-1',
  pending_token_expires_at: LATER,
  channels: ['email'],
};

const calls = (answer: unknown) => {
  const sent: { path: string; body: unknown }[] = [];
  const post = jest.fn((path: string, init: { body: unknown }) => {
    sent.push({ path, body: init.body });
    return Promise.resolve({ data: answer });
  });
  return { made: createOAuthCalls(post, () => Promise.resolve(DEVICE)), sent };
};

describe('provider sign-in', () => {
  it('sends the id token, its raw nonce, the intent and the device', async () => {
    const { made, sent } = calls(SIGNED_IN);
    await expect(made.signIn('google', TOKEN)).resolves.toMatchObject({
      kind: 'signed_in',
      newDevice: false,
    });
    expect(sent).toEqual([
      {
        path: '/v1/auth/oauth/google',
        body: { id_token: 'id-token-1', nonce: TOKEN.nonce, intent: 'sign_in', ...DEVICE },
      },
    ]);
  });

  it("sends Apple's name, and the locale on a sign-up only", async () => {
    const { made, sent } = calls(SIGNED_IN);
    await made.signIn('apple', { ...TOKEN, name: { first: 'Ada' } }, { locale: 'fr' });
    await made.signIn('apple', TOKEN, { intent: 'sign_up', locale: 'fr' });
    expect(sent[0]?.body).toMatchObject({ name: { first: 'Ada' } });
    expect(sent[0]?.body).not.toHaveProperty('locale');
    expect(sent[1]?.body).toMatchObject({ intent: 'sign_up', locale: 'fr' });
    expect(sent[1]?.body).not.toHaveProperty('name');
  });

  it('maps every answer: confirm the device, link first, no account, account exists', async () => {
    await expect(calls(CONFIRM).made.signIn('google', TOKEN)).resolves.toEqual({
      kind: 'confirm_device',
      pendingToken: 'pending-1',
      pendingExpiresAt: LATER,
      channels: ['email'],
    });
    await expect(
      calls({
        status: 'link_required',
        link_token: 'link-1',
        link_token_expires_at: LATER,
        email_hint: 'a•••@example.test',
        proofs: ['password', 'code'],
      }).made.signIn('google', TOKEN),
    ).resolves.toEqual({
      kind: 'link_required',
      linkToken: 'link-1',
      expiresAt: LATER,
      emailHint: 'a•••@example.test',
      proofs: ['password', 'code'],
    });
    await expect(calls({ status: 'not_linked' }).made.signIn('apple', TOKEN)).resolves.toEqual({
      kind: 'not_linked',
    });
    await expect(
      calls({ status: 'account_exists', session: SIGNED_IN }).made.signIn('apple', TOKEN),
    ).resolves.toMatchObject({ kind: 'signed_in' });
    await expect(
      calls({ status: 'account_exists', session: CONFIRM }).made.signIn('apple', TOKEN),
    ).resolves.toMatchObject({ kind: 'confirm_device' });
  });

  it("refuses the web's cookie-mode answer and anything off the contract", async () => {
    const { refresh_token: _left, ...cookie } = SIGNED_IN;
    await expect(calls(cookie).made.signIn('google', TOKEN)).rejects.toMatchObject({
      reason: 'bad_response',
    });
    await expect(calls({ status: 'nope' }).made.signIn('google', TOKEN)).rejects.toMatchObject({
      reason: 'bad_response',
    });
  });
});

describe('linking at S2', () => {
  it('asks for a code by e-mail', async () => {
    const { made, sent } = calls({ destination_hint: 'a•••', resend_at: AT, expires_at: LATER });
    await expect(made.startLinkCode('link-1')).resolves.toMatchObject({ destination_hint: 'a•••' });
    expect(sent).toEqual([{ path: '/v1/auth/oauth/link/start', body: { link_token: 'link-1' } }]);
  });

  it('proves the account with the password or the code', async () => {
    const signed = calls(SIGNED_IN);
    await expect(signed.made.link('link-1', { password: 'pw' })).resolves.toMatchObject({
      kind: 'signed_in',
    });
    expect(signed.sent[0]).toEqual({
      path: '/v1/auth/oauth/link',
      body: { link_token: 'link-1', password: 'pw' },
    });
    const confirm = calls(CONFIRM);
    await expect(confirm.made.link('link-1', { code: '482913' })).resolves.toMatchObject({
      kind: 'confirm_device',
    });
    expect(confirm.sent[0]?.body).toEqual({ link_token: 'link-1', code: '482913' });
  });
});

describe("the app's provider calls", () => {
  it('go out on the unsigned member client with this phone as the device', async () => {
    const post = jest
      .spyOn(unsignedApi, 'POST')
      .mockResolvedValue({ data: { status: 'not_linked' } } as never);
    await expect(oauthCalls.signIn('apple', TOKEN)).resolves.toEqual({ kind: 'not_linked' });
    expect(post).toHaveBeenCalledWith(
      '/v1/auth/oauth/apple',
      expect.objectContaining({ body: expect.objectContaining({ device_id: expect.any(String) }) }),
    );
  });
});
