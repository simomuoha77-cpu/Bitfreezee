import { env as cfEnv } from 'cloudflare:workers';
import { httpServerHandler } from 'cloudflare:node';
import { createRequire } from 'node:module';

// Mark runtime before loading the legacy Express app so it does not start
// Node timers or attempt to load a local .env file.
globalThis.__BITFREEZE_WORKER = true;
globalThis.__BITFREEZE_D1 = cfEnv.DB;
globalThis.__BITFREEZE_R2 = cfEnv.R2;
for (const [key, value] of Object.entries(cfEnv)) {
  if (typeof value === 'string') process.env[key] = value;
}
const require = createRequire(import.meta.url);
const app = require('./server.js');
app.listen(3000);
const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    globalThis.__BITFREEZE_D1 = env.DB;
    globalThis.__BITFREEZE_R2 = env.R2;
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string') process.env[key] = value;
    }
    const pathname = new URL(request.url).pathname;
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/internal/')) {
      return env.ASSETS.fetch(request);
    }
    return handler(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    globalThis.__BITFREEZE_D1 = env.DB;
    globalThis.__BITFREEZE_R2 = env.R2;
    const scheduler = require('./scheduler');
    ctx.waitUntil((async () => {
      await scheduler.runScheduledTasks();
    })());
  }
};
