/**
 * Password hashing for admins and members: Argon2id ([TR §13.2], MOD-01 rule 17, THR-01).
 * Bun's built-in Argon2id, so no native add-on.
 *
 * **Recommendation** (GAP-MOD01-15): 64 MiB memory, 3 passes. No source fixes the cost; this is
 * above the OWASP floor (19 MiB, 2 passes) and takes about 100 ms on a staging replica. The
 * parameters are encoded in each hash, so raising them later only affects new hashes; `needsRehash`
 * tells the sign-in path to re-hash with the current cost after a correct password.
 */
export const ARGON2_MEMORY_KIB = 65_536;
export const ARGON2_TIME_COST = 3;

const PARAMS = `m=${ARGON2_MEMORY_KIB},t=${ARGON2_TIME_COST}`;

/**
 * Every password is put in Unicode NFC before the rules, the breached-list check and the hash
 * (GAP-MOD01-15 (i)), so "é" typed as one code point or as "e" plus an accent is one password.
 */
export const normalisePassword = (password: string): string => password.normalize('NFC');

export const hashPassword = (password: string): Promise<string> =>
  Bun.password.hash(normalisePassword(password), {
    algorithm: 'argon2id',
    memoryCost: ARGON2_MEMORY_KIB,
    timeCost: ARGON2_TIME_COST,
  });

/** False for a wrong password and for a stored value that is not an Argon2id hash. */
export const verifyPassword = async (password: string, hash: string): Promise<boolean> => {
  if (!hash.startsWith('$argon2id$')) return false;
  try {
    return await Bun.password.verify(normalisePassword(password), hash, 'argon2id');
  } catch {
    return false;
  }
};

/** True when `hash` was made with other parameters than the current ones. */
export const needsRehash = (hash: string): boolean => !hash.includes(`$${PARAMS},`);

/**
 * A hash of a random password, computed once: verifying against it costs what a real check
 * costs, so an unknown e-mail takes as long as a wrong password (MOD-01 rule 8). The API makes it
 * before it listens (`main.ts`), so the first unknown e-mail after a start does not also pay for
 * making it (P-0296).
 */
let dummy: Promise<string> | undefined;
let dummyMade = false;
export const dummyPasswordHash = (): Promise<string> =>
  (dummy ??= hashPassword(crypto.randomUUID()).then((hash) => {
    dummyMade = true;
    return hash;
  }));

/** True once the dummy hash exists, so checking against it costs only the check. */
export const dummyPasswordHashReady = (): boolean => dummyMade;
