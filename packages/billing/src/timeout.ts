// P-1005 (TRX-781): a vendor client's timeout is a number, or a reader of its remote_config key
// asked on every call so an admin's change applies without a restart.

/** A call timeout in milliseconds, or a reader of one asked on every call. */
export type TimeoutOption = number | (() => Promise<number>);

/** The timeout for one call: the option's value, else `fallback` (the client's coded default). */
export const timeoutFor = async (
  option: TimeoutOption | undefined,
  fallback: number,
): Promise<number> => (typeof option === 'function' ? option() : (option ?? fallback));
