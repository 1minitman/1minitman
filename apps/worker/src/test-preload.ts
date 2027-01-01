import { installJsonbSerializerGuard } from '@1minitman/db/testing/jsonb-serializer-guard';

/*
 * Loaded before every worker test file (bunfig.toml). P-1413 (TRX-1188): a raw postgres() client
 * given JSON text for a json/jsonb parameter throws, instead of storing a JSON string (the guard's
 * header says why and how to fix one).
 */
await installJsonbSerializerGuard(import.meta.dir);

// P-1412 (TRX-1187): a query on a pool while a transaction of that pool is open in the same
// context fails the test (same-pool-guard). `log` or any other value set by the caller wins.
process.env.DB_SAME_POOL_GUARD ??= 'throw';
