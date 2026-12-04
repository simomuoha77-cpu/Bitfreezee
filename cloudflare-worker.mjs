import './worker-init.mjs';
import { httpServerHandler } from 'cloudflare:node';
import app from './server.js';
import scheduler from './scheduler.js';

app.listen(3000);
const handler = httpServerHandler({ port: 3000 });

export default {
  fetch(request, env, ctx) {
    globalThis.__BITFREEZE_D1 = env.DB;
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
    ctx.waitUntil((async () => {
      await scheduler.runScheduledTasks();
    })());
  }
};
