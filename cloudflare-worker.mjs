import './worker-init.mjs';
import { httpServerHandler } from 'cloudflare:node';
import app from './server.js';

app.listen(3000);
const server = httpServerHandler({ port: 3000 });
// httpServerHandler returns an object with a fetch() method; accept either shape.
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
    if (!url.pathname.startsWith('/api/') && !url.pathname.startsWith('/internal/')) {
      return env.ASSETS.fetch(request);
    }
    try {
      return await serve(request, env, ctx);
    } catch (e) {
      console.error('[worker] request failed:', e && e.stack ? e.stack : e);
      // Add ?debug=<ADMIN_SECRET> to the URL to see the error text in the browser.
      if (env.ADMIN_SECRET && url.searchParams.get('debug') === env.ADMIN_SECRET) {
        return new Response('Worker error:\n' + (e && e.stack ? e.stack : String(e)), {
          status: 500,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      }
      return Response.json({ success: false, message: 'Server error' }, { status: 500 });
    }
  },
};
