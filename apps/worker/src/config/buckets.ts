// The R2 bucket names the worker's jobs read (P-0532, TRX-317; the P-0473 ruling): a setting that
// is set is used as given. The `.env.example` name stands in for a missing one only on a local
// machine (`APP_ENV=local`); anywhere else a missing name is reported as missing, so the job fails
// and names the setting, never writes to a bucket of a default name.

/** The bucket to use, or null when the setting is missing outside `local`. */
export const bucketName = (
  appEnv: string | undefined,
  value: string | undefined,
  localDefault: string,
): string | null => {
  if (value) return value;
  return appEnv === 'local' ? localDefault : null;
};
