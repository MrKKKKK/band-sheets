/**
 * e2e only (e2e/harness/core.html, built by e2e/vite.csp.config.ts; never imported by the app): exposes the REAL
 * core client (Worker + WebAssembly) as `window.__core`, loaded the way the app will load it (dynamic import).
 */
import type { CoreClient } from '../coreClient';

declare global {
  interface Window {
    __core?: CoreClient;
  }
}

const { createCoreClient } = await import('../coreClient');
window.__core = createCoreClient();
