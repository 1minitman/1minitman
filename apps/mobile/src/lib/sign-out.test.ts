import { QueryClient } from '@tanstack/react-query';
import { Image } from 'expo-image';
import * as SecureStore from 'expo-secure-store';
import { usePreferencesStore } from '@/stores/preferences';
import { useSessionStore } from '@/stores/session';
import { useDeckStore } from '@/stores/deck';
import { useMenuStore } from '@/stores/menu';
import { useLikesFilterStore } from './likes';
import { noteBlocked, wasBlockedHere } from './safety';
import { useChatOutboxStore } from './chat-outbox';
import { clearDropped, useDroppedWritesStore } from './dropped-writes';
import { useSupportOutboxStore } from './support';
import { OVERLAY_KEYS } from './catalogue';
import { applyConfig, CONFIG_CACHE, useConfigStore } from './config';
import { CONFIG } from './config.test-support';
import { outbox, useOutboxStore } from './outbox';
import { clearLocalData } from './sign-out';
import { armIntro, isIntroArmed } from './use-intro-session';
import { defineKey, kv } from './storage/kv';
import { z } from 'zod';

// The outbox reports through Sentry, whose module Jest cannot load.
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('./auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'this-device-only',
  deleteItemAsync: jest.fn(() => Promise.resolve()),
}));

jest.mock('expo-image', () => ({
  Image: {
    clearMemoryCache: jest.fn(() => Promise.resolve(true)),
    clearDiskCache: jest.fn(() => Promise.resolve(true)),
  },
}));

const CACHED = defineKey('test.cached', z.string(), 'none');

describe('clearLocalData', () => {
  it("keeps the public configuration and the published copy, which are not the member's (P-0714)", async () => {
    const config = { appVersion: '0.1.0', fetchedAt: 1, config: CONFIG() };
    kv.set(CONFIG_CACHE, config);
    // A signed answer (the member's own flags) is in memory when they sign out.
    applyConfig(CONFIG({ sign_in: { phone: true } }), 'network', 2, { signed: true });
    const overlay = { version: 2, etag: '"v2"', strings: { 'common.retry': 'Again' } };
    kv.set(OVERLAY_KEYS.en, overlay);
    kv.set(CACHED, 'theirs');

    await clearLocalData(new QueryClient());

    expect(kv.get(CACHED)).toBe('none');
    expect(kv.get(CONFIG_CACHE)).toEqual(config);
    // The member's answer leaves memory; the public one comes back (resetToPublicConfig).
    expect(useConfigStore.getState()).toMatchObject({ config: CONFIG(), source: 'cache' });
    expect(kv.get(OVERLAY_KEYS.en)).toEqual(overlay);
    kv.remove(OVERLAY_KEYS.en);
    kv.remove(CONFIG_CACHE);
  });

  it('leaves nothing of the member on the device', async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['v1', 'me'], { nickname: 'someone' });
    useSessionStore.getState().setAccessToken('access-token');
    usePreferencesStore.getState().setHapticsEnabled(false);
    kv.set(CACHED, 'theirs');

    await clearLocalData(queryClient);

    expect(SecureStore.deleteItemAsync).toHaveBeenCalledWith(
      'auth.refresh_token',
      expect.anything(),
    );
    expect(useSessionStore.getState().accessToken).toBeNull();
    expect(queryClient.getQueryData(['v1', 'me'])).toBeUndefined();
    expect(kv.get(CACHED)).toBe('none');
    expect(usePreferencesStore.getState().hapticsEnabled).toBe(true);
  });

  it("forgets the members this member's deck skipped (P-0678)", async () => {
    useDeckStore.getState().done('0190f0f0-0000-7000-8000-0000000000d1');
    await clearLocalData(new QueryClient());
    expect(useDeckStore.getState().gone.size).toBe(0);
  });

  it('forgets who this member blocked here: no D4 closes for the next member (P-0981)', async () => {
    noteBlocked('0190f0f0-0000-7000-8000-0000000000d2');
    await clearLocalData(new QueryClient());
    expect(wasBlockedHere('0190f0f0-0000-7000-8000-0000000000d2')).toBe(false);
  });

  it("forgets D7F's filter: the next member starts unfiltered (P-0909)", async () => {
    useLikesFilterStore.setState({ filter: { sort: 'near', kinds: ['like'] } });
    await clearLocalData(new QueryClient());
    expect(useLikesFilterStore.getState().filter).toBeNull();
  });

  it("forgets the chat messages the outbox could not send: the member's words (P-0883)", async () => {
    useChatOutboxStore.setState({
      dropped: [
        {
          conversationId: 'c',
          text: { clientMsgId: 'k', body: 'Private', replyTo: null },
          error: null,
        },
      ],
    });
    await clearLocalData(new QueryClient());
    expect(useChatOutboxStore.getState().dropped).toEqual([]);
  });

  it("forgets the messages to support the server refused: the member's words (P-0878)", async () => {
    useSupportOutboxStore.setState({ refused: [{ id: 'x', body: 'Private', error: null }] });
    await clearLocalData(new QueryClient());
    expect(useSupportOutboxStore.getState().refused).toEqual([]);
  });

  it('forgets the intros this member opened: the next member must tap Start (P-1045)', async () => {
    armIntro('0190f0f0-0000-7000-8000-0000000000a9');
    await clearLocalData(new QueryClient());
    expect(isIntroArmed('0190f0f0-0000-7000-8000-0000000000a9')).toBe(false);
  });

  it("empties the image caches, memory and disk: no member's photo stays (P-1044)", async () => {
    await clearLocalData(new QueryClient());
    expect(Image.clearMemoryCache).toHaveBeenCalled();
    expect(Image.clearDiskCache).toHaveBeenCalled();
  });

  it('a cache that cannot be emptied still lets the rest of the sign-out run, then says so', async () => {
    jest.mocked(Image.clearDiskCache).mockRejectedValueOnce(new Error('disk'));
    useMenuStore.getState().show();
    await expect(clearLocalData(new QueryClient())).resolves.toBeUndefined();
    expect(useMenuStore.getState().open).toBe(false);
  });

  it('closes the menu, where sign-out is pressed', async () => {
    useMenuStore.getState().show();
    await clearLocalData(new QueryClient());
    expect(useMenuStore.getState().open).toBe(false);
  });

  it('still clears everything else when the refresh token could not be deleted, then says so', async () => {
    jest.mocked(SecureStore.deleteItemAsync).mockRejectedValueOnce(new Error('keychain'));
    const queryClient = new QueryClient();
    queryClient.setQueryData(['v1', 'me'], { nickname: 'someone' });
    useSessionStore.getState().setAccessToken('access-token');
    usePreferencesStore.getState().setHapticsEnabled(false);
    kv.set(CACHED, 'theirs');

    await expect(clearLocalData(queryClient)).rejects.toThrow('keychain');

    expect(useSessionStore.getState().accessToken).toBeNull();
    expect(queryClient.getQueryData(['v1', 'me'])).toBeUndefined();
    expect(kv.get(CACHED)).toBe('none');
    expect(usePreferencesStore.getState().hapticsEnabled).toBe(true);
  });

  it('empties the outbox, so nothing the previous member queued is sent under the next session', async () => {
    outbox.setMember('usr_test');
    const remove = outbox.registerSender('test.reaction', { send: async () => {} });
    outbox.enqueue('test.reaction', { target: 'theirs' });
    expect(useOutboxStore.getState().pending).toBe(1);

    await clearLocalData(new QueryClient());

    expect(outbox.pending()).toEqual([]);
    expect(useOutboxStore.getState().pending).toBe(0);
    remove();
  });

  it('P-1184: what the outbox still held is counted for the notice, which stays after sign-out', async () => {
    clearDropped();
    outbox.setMember('usr_test');
    outbox.enqueue('test.reaction', { target: 'one' });
    outbox.enqueue('test.status', { target: 'two' });

    await clearLocalData(new QueryClient());

    expect(outbox.pending()).toEqual([]);
    expect(useDroppedWritesStore.getState().unsentAtSignOut).toBe(2);
    // An empty outbox adds nothing.
    await clearLocalData(new QueryClient());
    expect(useDroppedWritesStore.getState().unsentAtSignOut).toBe(2);
    clearDropped();
  });

  it('runs the later steps when an earlier one throws', async () => {
    const queryClient = new QueryClient();
    jest.spyOn(queryClient, 'clear').mockImplementation(() => {
      throw new Error('cache');
    });
    kv.set(CACHED, 'theirs');

    await expect(clearLocalData(queryClient)).rejects.toThrow('cache');
    expect(kv.get(CACHED)).toBe('none');
  });
});
