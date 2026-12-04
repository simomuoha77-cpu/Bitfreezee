# Casino backend connection fix

## What was broken

The partner-facing Developer API creates Casino credentials in the `developer_credentials` D1 table. Its `/api/developer/casino/launch` endpoint returns a game URL containing that credential's API key. However, the game endpoints' `requireApiKey` middleware checked only the legacy `api_keys` table. As a result, the game page could launch with a valid Developer API key but its state, balance, bet, and cashout requests were rejected as `401 Invalid or missing API key`.

## What changed

- `db.js` now has `isActiveDeveloperCasinoKey()` to validate active credentials scoped to the Casino product and record their usage.
- `server.js` `requireApiKey` now accepts either a valid legacy API key or an active Casino Developer API key.
- Revoked credentials and credentials for other products are still rejected.
- The Developer API secret remains server-side and is still required for server-to-server Developer API calls.
- Existing legacy API keys continue to work.

No database migration is required; the `developer_credentials` table already exists in migration `0001_initial.sql`.

## Required live configuration

For real-money launches, keep `JUANAI_USER_TOKEN_SECRET` configured and register the partner wallet using the Casino Developer API wallet registration endpoint. The partner's backend must call `/api/developer/casino/launch` for the authenticated player and open the returned `launchUrl`. Do not create or guess a player `utoken` in browser JavaScript.

## Dashboard launch behavior

The JuanAI dashboard's Aviator/JetX buttons no longer try to list or create API keys through admin-only endpoints. They require the current page URL to contain the partner-issued `key` and fresh signed `utoken`, then open the matching game page with both values. If no signed player session is present, the dashboard explains that the game must be launched from the betting site; it does not invent a user identity or expose the admin secret.
