# Bitfreezee on Cloudflare Workers + D1

This is a Cloudflare migration branch. The original uploaded ZIP remains the untouched rollback copy; `db.js` in this package targets D1. No MongoDB URI is used by the Worker entrypoint.

## Create and bind D1 and R2

```bash
npm install
npx wrangler d1 create bitfreezee-db
```

Copy the generated `database_id` into `wrangler.jsonc` (replace `REPLACE_WITH_D1_DATABASE_ID`). Create the R2 bucket used for casino artwork: `npx wrangler r2 bucket create bitfreezee-assets`. Then apply the additive schema:

```bash
npx wrangler d1 migrations apply bitfreezee-db --remote
```

## Configure secrets

Set only the providers you actually use. Never commit `.env`:

```bash
npx wrangler secret put ADMIN_SECRET
npx wrangler secret put GEMINI_KEY
npx wrangler secret put GROQ_KEY
npx wrangler secret put FDORG_KEY
npx wrangler secret put SOFABETS_BASE
npx wrangler secret put JUANAI_USER_TOKEN_SECRET
```

Add the remaining integration keys through `wrangler secret put NAME` as required by `.env.example` and the integration modules.

## Local check and deploy

```bash
npm install
npx wrangler dev
npx wrangler deploy
```

The Worker URL is printed by Wrangler. `/api/health` can be used as a health check if that route is enabled in this source version.

## Important compatibility notes

- This Worker uses Cloudflare's supported Express `httpServerHandler` integration and `nodejs_compat` runtime APIs.
- D1 migrations create tables only when absent; they do not drop or reset existing data.
- The legacy scheduler's Node `setInterval` loops are intentionally not started in Workers. A 5-minute Cron Trigger calls the due refresh/expiry functions.
- The Aviator implementation currently owns live round timers in isolate memory (`setInterval` in `casino.js`). That state is not durable across Worker isolate eviction and is NOT safe for production real-money settlement until moved to a Durable Object with persistent state. Do not accept real-money bets on this migration build until that is completed and concurrency/settlement tests pass.
- Verify every API route and external provider integration in a Cloudflare preview before switching DNS or using live balances.


### Storage note (D1-only deployment)
Casino game artwork is stored in the existing D1 `settings` table in small chunks. This deployment does not require an R2 bucket or an R2 binding.
