# Promore Auto Responder

A Cloudflare Worker that responds to Instagram comments that contain the whole word `link`, ignoring case. `Link!` and `Please send me the link` both qualify. Comments without that word get neither a public reply nor an Instagram DM. Comments from `@promore.cosmetics` are skipped even when they mention `link`. It selects a public reply and a private DM from a stored Promore reply library. Normal webhook processing needs no OpenAI calls.

New to the project? Read [docs/PROJECT-GUIDE.md](docs/PROJECT-GUIDE.md) first: architecture, setup, deployment, troubleshooting and history.

## Demo requests

A comment containing the whole word `demo` (any letter case) gets a public reply and a DM with the demo video link. The keyword, link and reply texts are in the `demo` block of [config/automation.json](config/automation.json); they do not use the stored reply library. Demo and Link responses are deduplicated separately, so one customer can get one of each per post. If a comment contains both words, Demo wins.

## What happens when someone comments

1. The Worker verifies the Meta webhook signature and checks for the whole word `link` without regard to case.
2. For a match, it picks one of 200 public replies and one of 200 DM templates, then inserts the approved product URL into the DM.
3. In live mode, it checks Instagram eligibility and attempts the private DM first. Once Meta confirms the DM, the public reply includes one of six short confirmations, such as “We popped the link into your DMs.” If the DM is disabled or unconfirmed, the Worker uses the base public reply.
4. The Worker posts one Slack report to the `vertical-tech-ai-auto` channel (set in `config/automation.json`). No DMs are sent. Reports include comment text, available Instagram links, the keyword result, drafts, delivery outcomes, and errors. Internal IDs, event type, library version, and delivery mode stay out of the Slack message.

A SQLite Durable Object stores the reply library and permits at most one public reply and one DM per customer per post. It also blocks repeat attempts for the same comment and action. Both sends are skipped when the customer or post ID is unavailable. See [Working.md](Working.md) for the processing flow, eligibility rules, and failure handling.

## Local development

Use Node.js 24 and npm.

```sh
npm ci
npm test
npm run dev -- --local
```

The tests build the Worker and use local SQLite with mocked outbound APIs. Wrangler stores local state in the ignored `.wrangler/` directory. Set `CLOUDFLARE_CF_FETCH_ENABLED=false` to skip Wrangler’s optional request metadata fetch and `WRANGLER_SEND_METRICS=false` to disable telemetry. Use an ignored `.dev.vars` file for any local secrets you need.

Edit [config/automation.json](config/automation.json) to change keywords, ignored commenter usernames, approved URLs, delivery settings, or Slack routing. The checked-in configuration is **live** and allows both Instagram actions. Use `delivery.mode: "dry-run"` to select replies without sending them through Instagram. Slack reports still run in dry-run mode when enabled. Set `enabled: false` to stop comment processing and Slack reports while keeping webhook verification and diagnostics.

## Credentials and bindings

| Name | Purpose |
| --- | --- |
| `META_VERIFY_TOKEN` | Meta webhook subscription verification token. |
| `META_APP_SECRET` | Verifies incoming webhook signatures. |
| `META_IG_ACCESS_TOKEN` | Authenticates Instagram Graph API requests. |
| `META_IG_USER_ID` | Instagram sending account and self-comment check. |
| `META_IG_WEBHOOK_ACCOUNT_ID` | Expected account ID in webhook entries. |
| `SLACK_BOT_TOKEN` | Opens and posts to Slack DMs. Needs `im:write` and `chat:write`. |
| `SLACK_USER_ID` | No longer used for reports. The bot must be a member of the configured channel. |
| `REPLY_LIBRARY_ADMIN_TOKEN` | Authorizes manual library publication and rollback. |
| `PROMORE_COMMENT_LEDGER` | SQLite Durable Object binding managed by Wrangler. |

Store sensitive values in Cloudflare Worker secrets. The Worker contacts `graph.instagram.com` and `slack.com`. `OPENAI_API_KEY` belongs only in a secure maintenance environment if an API-generated library is requested.

## Reply library maintenance

The Worker seeds empty storage on the first health check or matching webhook from [config/reply-library.seed.json](config/reply-library.seed.json). Subsequent deployments retain the active library.

Refresh the library only on request. To generate a candidate through OpenAI, set `OPENAI_API_KEY` in the maintenance environment, then run:

```sh
npm run replies -- generate /tmp/promore-replies.json
```

This makes two requests, one for public replies and one for DMs. The output path must not already exist. Review the copy and any reported near duplicates before publishing. You can also publish the bundled seed or another validated JSON file without an OpenAI key.

Set `REPLY_LIBRARY_WORKER_URL` and supply the target Worker's `REPLY_LIBRARY_ADMIN_TOKEN` securely before running either maintenance command:

```sh
npm run replies -- publish /tmp/promore-replies.json
npm run replies -- rollback
```

Publishing validates and activates both lists together. Rollback swaps the active library with its previous version.

## Production deployment and verification

Cloudflare Workers Builds deploys the production Worker from the GitHub `main` branch. Run `npm test` before pushing. The suite includes a check that only a comment containing the whole word `link` gets an Instagram response and repeated signed webhooks send at most one DM and one public reply per comment, even after a restart. A separate test covers concurrent repeat comments from 70 customers and verifies the same customer can still request a link on a different post. The suite also verifies that the brand account is ignored when identified from the webhook or the Meta lookup. Then check the Cloudflare build result and [production health](https://promore-auto-responder.developer-hrishikesh.workers.dev/health). For a manual deployment from a Cloudflare-authenticated environment, use `npm run deploy`.

| Route | Purpose |
| --- | --- |
| `GET /health` | Reports the Worker version, webhook diagnostics, library state and counts, and delivery prerequisites. |
| `GET /webhook` | Handles Meta’s subscription challenge. |
| `POST /webhook` | Validates and acknowledges the event, then processes comments in the background. |
| `PUT /admin/reply-library` | Validates and publishes both reply lists using bearer authentication. |
| `POST /admin/reply-library/rollback` | Restores the previous library using bearer authentication. |

After deployment, look for `webhook.status: "available"` and `replyLibrary.status: "ready"` with 200 entries per channel. A webhook 200 confirms ingestion. Use `meta_action_outcome` to trace the comment ID, action, status, and Meta response ID for confirmed sends. `duplicate_skipped` records the prior reservation status. `repeat_customer_comment_skipped` links suppressed repeat comments to the original comment that claimed the response. `sendingEnabled` indicates that the required configuration is present and the library is ready. It does not test the Meta token. Review `reserved` or `failed_uncertain` outcomes before attempting manual recovery because Meta may already have accepted the send.
