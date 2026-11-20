# Promore Auto Responder

A Cloudflare Worker that verifies Instagram webhooks, matches comment keywords, selects a public reply and a private message from a stored reply library, and sends them through Instagram. A SQLite Durable Object prevents repeated sends for the same comment and action. Slack DMs report the outcome.

**The checked-in configuration uses `delivery.mode: "live"` and permits both public and private replies.** With an active reply library, valid Instagram credentials, and the Durable Object binding, it can send real messages. Set the mode to `"dry-run"` to select and report replies without Instagram sends. Slack notifications still run in dry-run mode when configured.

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
| `delivery.mode` | Only `live` attempts Instagram delivery. Use `dry-run` to generate drafts. |
| `delivery.allowPublicReplies` / `allowPrivateReplies` | Permit each action independently. |
| `links` | Approved URL catalog and default ID. First keyword-matching entry wins; otherwise the default entry is used. Keep a valid default. |
| `notifications.slack.enabled` | Enable Slack reports for skipped comments, decisions, and failures. |


## Credentials and bindings

| Name | Purpose |
| --- | --- |
| `META_VERIFY_TOKEN` | Match Meta's webhook subscription verification token. |
| `META_APP_SECRET` | Verify incoming POST bodies with HMAC-SHA256. |
| `META_IG_ACCESS_TOKEN` | Authenticate Instagram Graph API requests. |
| `META_IG_USER_ID` | Instagram account used for sending and self-comment detection. |
| `META_IG_WEBHOOK_ACCOUNT_ID` | Expected webhook entry account ID; checked separately from the sending account ID. |
| `SLACK_BOT_TOKEN` | Open a DM and post reports. Requires suitable Slack permissions. |
| `SLACK_USER_ID` | Existing Slack DM recipient. Shubhi receives a copy in the configured channel `D0B4LPR9JG7`. |
| `REPLY_LIBRARY_ADMIN_TOKEN` | Worker secret for publishing and rolling back reply libraries. Use a separate high entropy token and provide it securely to the maintenance command. |
| `PROMORE_COMMENT_LEDGER` | Wrangler-managed Durable Object binding, configured in `wrangler.jsonc`. |

For deployment, store sensitive values as Cloudflare Worker secrets, for example `npx wrangler secret put META_APP_SECRET`. Configure account and recipient IDs as Worker variables or secrets. Cloudflare authentication is also required to deploy. The Worker calls `graph.instagram.com` and `slack.com`. Only the maintenance command contacts `api.openai.com`. The Slack bot needs `im:write` to open the existing DM and `chat:write` to post. The bot must have access to Shubhi’s exact DM channel.

## Routes and verification

| Request | Result |
| --- | --- |
| `GET /health` | Configuration presence, delivery readiness, reply library version and counts, trigger settings, and persisted webhook diagnostic counts. No secret values are returned. |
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

Reservations never expire automatically. Investigate `reserved` and `failed_uncertain` records before any manual recovery: a send may have succeeded even when its outcome could not be confirmed. Slack reports are not deduplicated. There is no automatic retry queue or rate-limit backoff. Every keyword match requests both channels; Per-action configuration switches still apply.


## Build or refresh the reply library

The starter library in `config/reply-library.seed.json` contains 200 public replies and 200 DM templates prepared without an external API. On the first health check or matching webhook, the Worker validates the bundled starter and saves it to an empty Durable Object. Later deployments preserve any stored library. To reactivate the starter manually, run `npm run replies -- publish config/reply-library.seed.json` with the Worker’s URL and admin token.

Run the generation workflow only on an explicit request. There is no scheduled refresh. Use a secure maintenance environment with `OPENAI_API_KEY` and optionally `REPLY_GENERATION_MODEL` (defaults to `gpt-5-mini`).

```sh
npm run replies -- generate /tmp/promore-replies.json
npm run replies -- publish /tmp/promore-replies.json
```

Generation makes two requests, one for 200 public replies and one for 200 DM templates. Review the file for brand voice and any near duplicates flagged by the command before publishing. The output path must be new. Publishing requires `REPLY_LIBRARY_WORKER_URL` and the same `REPLY_LIBRARY_ADMIN_TOKEN` as the target Worker. It performs no generation and atomically activates both lists. An invalid upload leaves the active library intact.

The GitHub deployment includes the starter library. An admin token is needed only for later manual publication and rollback. During refreshes, the Worker continues selecting from the active library until both replacement lists are published.

Check `/health` for `replyLibrary.status: "ready"` and counts of 200 each. The previous version can be restored with `npm run replies -- rollback`. After the production cutover, remove the obsolete `OPENAI_API_KEY` binding from the Worker. Keep the key in the maintenance environment only.
