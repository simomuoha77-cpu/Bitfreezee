import './worker-init.mjs';
import { httpServerHandler } from 'cloudflare:node';
import app from './server.js';

app.listen(3000);

const server = httpServerHandler({ port: 3000 });
const serve = typeof server === 'function'
  ? server
  : (request, env, ctx) => server.fetch(request, env, ctx);

export default {
  async fetch(request, env, ctx) {
    globalThis.__BITFREEZE_D1 = env.DB;

    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string') process.env[key] = value;
    }

    const url = new URL(request.url);

    if (!url.pathname.startsWith('/api/') &&
        !url.pathname.startsWith('/internal/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      return await serve(request, env, ctx);
    } catch (e) {
      console.error('[worker] request failed:', e?.stack || e);
      return Response.json(
        { success: false, message: 'Server error' },
        { status: 500 }
      );
    }
  }
};
