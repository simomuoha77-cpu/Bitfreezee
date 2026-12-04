# Bitfreezee Casino Backend (Cloudflare)

This restored build retains the original casino game engine and partner integration while removing football-facing routes and football provider modules.

## Retained casino features
- Aviator and JetX server-authoritative game APIs
- Casino catalogue, sessions, game images, bet/history/balance endpoints
- Partner API-key authentication
- Signed user-token verification
- Partner wallet debit/credit/balance bridge
- Casino API Pro server-side integration modules
- Admin-protected API-key, wallet and casino image management
- Cloudflare Worker + D1 deployment configuration

## Deploy
1. Install Node.js 20+.
2. Run `npm install`.
3. Confirm your Cloudflare D1 database binding in `wrangler.jsonc`.
4. Apply migrations with `npm run db:migrate`.
5. Set secrets in Cloudflare (never commit credentials): `ADMIN_SECRET`, casino API credentials, user-token signing secret, and partner wallet settings required by your integration.
6. Run `npm run dev` to test locally, then `npm run deploy`.

## Important
This archive restores the integration code; it cannot verify your external Casino API Pro account, partner wallet URL, provider credentials, or live-money authorization. Configure those values in Cloudflare before enabling real-money play. Do not use test credentials for live transactions.
