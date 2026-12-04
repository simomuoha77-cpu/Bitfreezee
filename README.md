# Casino (Cloudflare Worker)

Your own crash-game casino (Aviator + JetX), nothing else.

- `/` lobby, `/casino/aviator.html`, `/casino/jetx.html` games, `/admin.html` owner tools
- Wallet is stored in Cloudflare D1 (`players`, `wallet_tx`). New players get play money (`DEMO_START_BALANCE`, default 1000). No real deposits yet.
- Round engine: `casino.js`. Wallet: `walletClient.js`. Betting: `casinoIntegration.js`.

## Secrets (Worker -> Settings -> Variables and Secrets, type Secret)
- `JUANAI_USER_TOKEN_SECRET` signs player sessions
- `ADMIN_SECRET` unlocks /admin.html
- `DEMO_START_BALANCE` optional, default 1000

## Database
Run `migrations/0002_casino.sql` once in the D1 console (bitfreezee_db).
