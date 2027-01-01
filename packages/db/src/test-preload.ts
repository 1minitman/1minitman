import { installJsonbSerializerGuard } from './testing/jsonb-serializer-guard';

/*
 * Loaded before every db test file (bunfig.toml). P-1413 (TRX-1188): a raw postgres() client given
 * JSON text for a json/jsonb parameter throws, instead of storing a JSON string (the guard's header
 * says why and how to fix one).
 */
await installJsonbSerializerGuard(import.meta.dir);
