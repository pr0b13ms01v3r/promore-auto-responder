# Promore Auto Responder

Cloudflare Worker for Meta comment webhook intake. **Dry-run only:** this version never sends public replies or private messages.

## Setup

1. Configure Cloudflare secrets: `META_VERIFY_TOKEN` (a random value you generate) and `META_APP_SECRET` (from Meta App settings). Do not commit credentials.
2. Deploy from connected production branch or run `npm install && npm run deploy`.
3. In Meta configure callback URL `https://<your-worker-url>/webhook` and paste the same `META_VERIFY_TOKEN` as the Verify token.
4. Once Meta verification succeeds, subscribe the relevant comment webhook and enable the account-level subscription according to Meta's setup instructions.
5. Check `/health` for a readiness response. Signed POST webhooks are validated and acknowledged but not acted upon.

## Safety

No outbound API calls or auto-replies are implemented. Before enabling sends, add account-specific rules, comment-id deduplication, rate limits, an explicit allow-list/kill switch, and eligible private-reply window checks. Store tokens in Cloudflare secrets, never GitHub.
