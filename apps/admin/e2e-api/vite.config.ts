import { mergeConfig } from 'vite';
import base from '../vite.config';
import { API_PORT, CONSOLE_PORT } from './settings';

// The console as it ships (built, then served), with `/admin/v1` forwarded to the API this run
// starts: the session cookie is SameSite=Strict, so the console and the API share an origin.
export default mergeConfig(base, {
  root: new URL('..', import.meta.url).pathname,
  preview: {
    port: CONSOLE_PORT,
    strictPort: true,
    proxy: { '/admin/v1': `http://localhost:${API_PORT}` },
  },
});
