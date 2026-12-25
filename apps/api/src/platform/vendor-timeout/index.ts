import { type VendorTimeoutKey, vendorTimeoutFrom } from '@1minitman/db';

// P-1005 (TRX-781; migration 0293): a vendor call's timeout, read from its key when the call is
// made. The coded value is used when the key is unset or out of its bounds, or when the config
// cannot be read at all: a config read that fails must never fail the vendor call it times.

/** Reads one key's value; null when it is not set. */
export type ConfigRead = (key: VendorTimeoutKey) => Promise<unknown>;

/** A reader per key, for a client option that takes `() => Promise<number>`. */
export const vendorTimeoutReader =
  (read: ConfigRead) => (key: VendorTimeoutKey) => async (): Promise<number> =>
    vendorTimeoutFrom(key, await read(key).catch(() => null));
