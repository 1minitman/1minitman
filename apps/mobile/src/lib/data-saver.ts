import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { z } from 'zod';
import { SETTINGS_KEY, settingsCalls } from './settings';
import { defineKey, kv } from './storage/kv';

/**
 * P-1186 (TRX-960; P-1127 survey N9): the member's data saver, `user_settings.data_saver` (STD-03
 * section 9.1: extra photos load only on tap, no clip autoplay). The setting lives on the server and
 * is switched in D17. This one boolean is mirrored on the device for first paint (STD-12 section 3:
 * "mirrored in MMKV for first paint"), so a cold start does not prefetch before the settings answer
 * arrives. It is the member's own setting, not cached content, so the query cache staying in memory
 * (P-1127 N3) does not cover it (coordinator, 28 Dec 2026). Removed on sign-out with the other
 * member keys.
 */
export const DATA_SAVER_KEY = defineKey('settings.dataSaver.v1', z.boolean(), false);

/** How long a settings answer is fresh for the screens that only read the data saver. */
const FRESH_MS = 60_000;

/** Whether data saver is on: the server's answer when known, else the device's last copy. */
export const useDataSaver = (): boolean => {
  const live = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: settingsCalls.settings,
    staleTime: FRESH_MS,
  }).data?.data_saver;
  useEffect(() => {
    if (live !== undefined) kv.set(DATA_SAVER_KEY, live);
  }, [live]);
  return live ?? kv.get(DATA_SAVER_KEY);
};
