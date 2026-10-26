# Promore Auto Responder

A Cloudflare Worker that verifies Instagram webhooks, matches comment keywords, asks OpenAI to draft both replies in one call, and can send Instagram public replies and private messages. A SQLite Durable Object prevents repeated sends for the same comment and action. Slack DMs report the outcome.

**The checked-in configuration uses `delivery.mode: "live"` and permits both public and private replies.** With the required credentials and binding, it can send real messages. Set the mode to `"dry-run"` for drafts without Instagram sends. Slack notifications still run in dry-run mode when configured.

See [Working.md](Working.md) for the request flow, delivery rules, persistence, and limitations.

## Development

Use Node.js 24 and npm (validated with Node 24.19.0 and npm 11.9.0).

```sh
npm ci
npm test
npm run dev -- --local
```

Wrangler emulates the Worker and its SQLite Durable Object locally. State is stored in ignored `.wrangler/`. Optional environment flags for isolated cloud development are `CLOUDFLARE_CF_FETCH_ENABLED=false` (skip unused Request.cf metadata retrieval) and `WRANGLER_SEND_METRICS=false`.

Create an ignored `.dev.vars` file only when credentials are needed. Do not commit secrets. No production credentials are needed for the test suite: outbound APIs are mocked, and tests use disposable SQLite storage.

## Configuration

Edit `config/automation.json`; Wrangler bundles it into the Worker, so changes require a rebuild/deployment.

| Setting | Behavior |
| --- | --- |
| `enabled` | Master switch for processing comments, including Slack reports. Webhook validation and diagnostic counters still run. |
| `trigger` | Keyword mode, whole-word or substring matching, and optional case sensitivity. Currently matches `link`, ignoring case. |
| `ai` | OpenAI model and brand instructions. Currently `gpt-5-mini`. |
| `delivery.mode` | Only `live` attempts Instagram delivery. Use `dry-run` to generate drafts. |
| `delivery.allowPublicReplies` / `allowPrivateReplies` | Permit each action independently. |
| `links` | Approved URL catalog and default ID. First keyword-matching entry wins; otherwise the default entry is used. Keep a valid default. |
| `notifications.slack.enabled` | Enable Slack reports for skipped comments, decisions, and failures. |

Unused Slack `mode`, `includeSkippedComments`, and `includeDecisions` settings were removed: they never controlled behavior. Slack delivery remains an instant DM with reports for both skipped and processed comments.

## Credentials and bindings

| Name | Purpose |
| --- | --- |
| `META_VERIFY_TOKEN` | Match Meta's webhook subscription verification token. |
| `META_APP_SECRET` | Verify incoming POST bodies with HMAC-SHA256. |
| `OPENAI_API_KEY` | Generate both reply drafts through one Responses API call. |
| `META_IG_ACCESS_TOKEN` | Authenticate Instagram Graph API requests. |
| `META_IG_USER_ID` | Instagram account used for sending and self-comment detection. |
| `META_IG_WEBHOOK_ACCOUNT_ID` | Expected webhook entry account ID; checked separately from the sending account ID. |
| `SLACK_BOT_TOKEN` | Open a DM and post reports. Requires suitable Slack permissions. |
| `SLACK_USER_ID` | Recipient of Slack DM reports. |
| `PROMORE_COMMENT_LEDGER` | Wrangler-managed Durable Object binding, configured in `wrangler.jsonc`. |

For deployment, store sensitive values as Cloudflare Worker secrets, for example `npx wrangler secret put META_APP_SECRET`. Configure account and recipient IDs as Worker variables or secrets. Cloudflare authentication is also required to deploy. Outbound HTTPS destinations are `api.openai.com`, `graph.instagram.com`, and `slack.com`.

## Routes and verification

| Request | Result |
| --- | --- |
| `GET /health` | Configuration presence, delivery readiness, trigger settings, and persisted webhook diagnostic counts. No secret values are returned. |
| `GET /webhook` | Return `hub.challenge` when subscription mode and verification token match; otherwise 403. |
| `POST /webhook` | Validate the body and signature, schedule processing, and return `EVENT_RECEIVED`. |

POST failures return 503 for a missing app secret, 413 for a body over 1 MiB, 401 for an invalid signature, or 400 for invalid JSON. Unknown paths return 404; unsupported webhook methods return 405.

`npm test` builds the Worker and exercises routing, signatures, keyword matching, reply guards, API failure handling, dry-run/action switches, Slack reports, concurrent reservations, and persistence across runtime restart. It does not contact external APIs.

## Deployment and operations

```sh
npx wrangler deploy --dry-run
npm run deploy
```

Deploy only after checking the delivery mode, account IDs, approved URLs, permissions, and credentials. The SQLite-backed Durable Object class and `promore-ledger-v1` migration are already configured; the Cloudflare plan must support them.

After deployment, check `/health`, the migration result, and structured logs such as `webhook_received`, `comment_skipped`, `comment_decision_processed`, `meta_action_reserved`, `duplicate_skipped`, `meta_action_outcome`, and `decision_failed`. A 200 webhook response acknowledges ingestion, not successful delivery. `sendingEnabled` reports a configuration gate, not verified API access.

Reservations never expire automatically. Investigate `reserved` and `failed_uncertain` records before any manual recovery: a send may have succeeded even when its outcome could not be confirmed. Slack reports and OpenAI calls are not deduplicated. There is no automatic retry queue or rate-limit backoff. Every keyword match requests both channels; AI does not choose channels or skip matched comments. Per-action configuration switches still apply.
