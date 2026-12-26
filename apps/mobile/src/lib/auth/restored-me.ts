import type { MeSchema } from '@1minitman/contracts';
import type { z } from 'zod';

type Me = z.infer<typeof MeSchema>;
type Listener = (me: Me, at: number) => void;

/**
 * The `/v1/me` answer the session just read (start-up restore or sign-in), handed to the query
 * cache so the tabs do not ask for it again a moment later (P-1101, survey P-1097 item 1d).
 * Held until the app's query client takes it; a listener added later still gets the last one.
 */
let latest: { me: Me; at: number } | null = null;
const listeners = new Set<Listener>();

export const noteFreshMe = (me: Me, at: number = Date.now()) => {
  latest = { me, at };
  for (const listener of listeners) listener(me, at);
};

export const onFreshMe = (listener: Listener): (() => void) => {
  listeners.add(listener);
  if (latest) listener(latest.me, latest.at);
  return () => listeners.delete(listener);
};

/** Tests only: forget the last answer. */
export const resetFreshMe = () => {
  latest = null;
  listeners.clear();
};
