import { env as cfEnv } from 'cloudflare:workers';

// Must run before server.js is evaluated (imported first in cloudflare-worker.mjs).
globalThis.__BITFREEZE_WORKER = true;
globalThis.__BITFREEZE_D1 = cfEnv.DB;
for (const [key, value] of Object.entries(cfEnv)) {
  if (typeof value === 'string') process.env[key] = value;
}
