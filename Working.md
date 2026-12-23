# How Promore Auto Responder works

## Project structure

| File | Responsibility |
| --- | --- |
| `src/index.js` | HTTP routing, signature validation, comment extraction, keyword matching for both flows (Link and Demo), reply selection, Instagram delivery, Slack reporting, and health checks. |
| `src/promore-comment-ledger.js` | SQLite-backed reply library, reservations, per-customer-per-post claims (separate scope for the Demo flow), and webhook diagnostics. |
| `src/reply-library.js` | Template validation and reply selection: `selectReplies` for Link (stored library) and `selectDemoReplies` for Demo (texts from config). |
| `src/logging.js` | Shared log version and structured logging helper. |
| `config/automation.json` | Link trigger and links, the whole `demo` block (trigger, video URL, reply texts), delivery switches, and the Slack channel. |
| `config/reply-library.seed.json` | Starter copy for an empty Durable Object. |
| `scripts/refresh-replies.js` | Manual generation, publication, and rollback. |
| `wrangler.jsonc` | Worker entry point, compatibility date, observability, Durable Object binding, and migration. |
| `tests/` | Local Worker integration tests and a mocked generation command test. |
| `package.json` / `package-lock.json` | Commands and reproducible development dependencies. Miniflare is a direct test dependency; Wrangler runs and bundles the Worker. |

## Request lifecycle

```mermaid
flowchart TD
    A[POST /webhook] --> B[Record received diagnostic]
    B --> C{Secret, size, signature, JSON valid?}
    C -->|No| D[Record rejection and return error]
    C -->|Yes| E[Extract comment events once]
    E --> F[Schedule diagnostics and comment processing]
    F --> G[Return EVENT_RECEIVED]
    F --> H{Automation enabled and a trigger matches? Demo is checked first, then Link}
    H -->|Disabled| I[Stop processing]
    H -->|No match| J[Slack skip report and log]
    H -->|Match| K[Select replies: stored library for Link, config texts for Demo]
    K --> L[Insert the approved URL in the DM: shop link or demo video]
    L --> M{Live mode and delivery prerequisites?}
    M -->|No| N[Dry-run or missing-prerequisite outcome]
    M -->|Yes| O[Check account and comment eligibility]
    O --> P[Reserve and attempt private action]
    P --> Q[Reserve and attempt public action]
    N --> R[Slack outcome report and log]
    Q --> R
```

`GET /webhook` implements Meta's subscription handshake. It requires `hub.mode=subscribe`, the configured verification token, and a nonempty challenge. The token comparison examines all bytes when lengths match.

For POST requests, the Worker first schedules the `received` counter. It requires `META_APP_SECRET`, reads at most 1 MiB from the raw body stream, and verifies `x-hub-signature-256`. The header must contain `sha256=` followed by 64 hexadecimal digits. HMAC is calculated over the original bytes before JSON parsing.

Valid JSON is inspected for `entry[].changes[]` with `field` equal to `comments` or `live_comments`, a string `value.text`, and a nonempty `value.id`. Each extracted comment contains its ID, text, media ID, optional permalink, entry account ID, and event field. The extracted list is reused for diagnostics and processing.

`ctx.waitUntil` runs processing and diagnostic writes beyond the HTTP response. An accepted webhook returns 200 before downstream work completes. Comments within a payload are processed sequentially; concurrent webhook requests can still overlap.

## Trigger and link selection

There are two flows. **Demo** is checked first. If a comment matches the Demo trigger it follows the Demo flow even when it also contains "link". Otherwise the Link trigger is checked.

**Demo trigger** (`demo.trigger` in `config/automation.json`). It uses the same whole-word, case-insensitive matcher as Link, with these differences:

- The keyword list includes spelling variants: `demo`, `demos`, `demoo`, `demooo`, `demonstration` and `डेमो`.
- `ignoreTagsAndUrls: true` runs `stripTagsAndUrls` on the text before matching. The text is normalised with NFKC (so full-width letters such as `Ｄｅｍｏ` become `Demo`), `@mentions` and web addresses are removed, and `#` is treated as a space. So `is there a demo?` and `#demo` match, while `@demo_store`, `demo.com`, `https://example.com/demo` and `demographic` do not.
- The reply texts and the link do not come from the stored library or the link catalog. They come from `demo.publicReplies`, `demo.privateReplies` and `demo.url` in the config. The URL must be `https` with no credentials.

The Link trigger does not use `ignoreTagsAndUrls`, so a username like `@link_xyz` can still trigger it.

When `enabled` is false, processing stops before keyword checks or notifications. The production trigger uses case-insensitive whole-word matching. `Link`, `Link!`, and `please send me the link` qualify. `blinking`, `hyperlink`, and comments without the word do not. Exact and substring modes remain available as configuration options.

Unmatched comments generate a skip log and, when enabled and configured, a Slack report. A Meta media lookup can still run to enrich the post shortcode for the Slack report.

Link selection (Link flow only; the Demo flow always uses `demo.url`) chooses the first catalog entry whose keyword appears anywhere in the comment, ignoring case. Without a match, it uses the entry matching `links.defaultId`. This is separate from the trigger check. A valid default catalog entry is required.

## Reply library and maintenance

The webhook extracts a trusted Instagram permalink when available. It uses the post shortcode from the webhook or attempts a media lookup. A lookup failure is recorded and processing continues.

For each matching **Link** comment, the Worker reads the active library from the existing Durable Object. (Demo comments skip the library: `selectDemoReplies` picks from the config texts using a hash of `demo:` plus the comment ID.) It hashes the library version and comment ID and uses separate parts of the hash to choose a public reply and a DM. Duplicate events pick the same texts within the same version. Existing delivery reservations still protect against repeated sends across a refresh.

Templates are validated before activation. Public replies have 8–18 words and at most one emoji. DMs have at most two emojis and one standalone `{link}` placeholder. The Worker inserts the approved URL from the link catalog. Validation rejects unexpected links, placeholders, normalized duplicate texts, and common public DM promises. The maintenance command also flags similar word sets for review.

The manual command generates the two lists in separate OpenAI requests with channel-specific prompts. Publishing and rollback use a bearer-authenticated admin route. The Durable Object updates the active and previous library in one storage transaction. The first read initializes empty storage from the validated starter bundled with the deployment. Later deployments keep the stored library. Delivery fails closed if the library cannot be initialized or read. There are no OpenAI calls from the Worker.

## Instagram delivery

Only `delivery.mode === "live"` invokes delivery. The initial readiness gate requires the Meta access token, sending user ID, expected webhook account ID, and Durable Object binding. Missing prerequisites produce `not_sent` results. This gate does not validate credentials, permissions, or comment eligibility.

Both channels are requested for every matching comment. Before delivery, the Worker requires:

1. Numeric comment and configured account IDs of 1–64 digits.
2. Exact equality between the webhook entry account and `META_IG_WEBHOOK_ACCOUNT_ID`.
3. A regular `comments` event. `live_comments` can be ingested and drafted but cannot be delivered.
4. An Instagram lookup of the comment using Graph API `v25.0`, returning the expected ID and a timestamp.
5. An author other than the configured sending account or an ignored username. The default ignored username is `@promore.cosmetics`. The signed webhook and the Meta lookup are checked independently. Identified self-comments are logged as skipped and get no Slack report.
6. A readable timestamp showing the comment is less than seven days old, because Meta only allows a DM within that window.
7. A stable author ID from the Meta lookup or signed webhook, and a post ID from the signed webhook. The Worker skips both sends when either is missing.

The eligibility check applies before either requested action, even when configuration permits only public replies. It is a local guard and does not replace Meta's permission or policy enforcement.

Private delivery runs first when enabled. Public delivery follows when enabled. After Meta returns a private message ID, the Worker adds one of several short brand-voice confirmations to the public comment. It also uses a previously recorded successful send if a duplicate event reaches public delivery. If private delivery is disabled or unconfirmed, the Worker sends the base public reply. The Worker checks the selected public text for URLs and common DM promises and rejects unresolved or invalid reply content before sending.

Each send reserves its comment/action pair before the API call:

| Action | Endpoint | Body |
| --- | --- | --- |
| Private | `/{META_IG_USER_ID}/messages` | `recipient.comment_id` and `message.text` |
| Public | `/{comment_id}/replies` | `message` |

API calls with a confirmed Meta reply or message ID are marked `sent`. The outcome log includes that response ID and the original comment ID. API errors or failures while marking success enter the failure path and attempt to mark `failed_uncertain`. If the outcome write itself fails, processing reports an error; the original reservation still blocks retries. Private failures returned as `failed_uncertain` do not automatically prevent the separate public action, but the public promise guard still applies.

## Persistent deduplication

All application ledger lookups deliberately use the existing Durable Object identity `promore-comment-actions-test-v2`. Despite its historical name, changing it would select a different store and lose access to existing deduplication history. The binding name, class name, migration tag, table schemas, and identity are preserved.

The `post_responses` table gives the first eligible comment exclusive ownership of the response for each customer and post. The claim is scoped by flow: Link rows store the bare media ID, and Demo rows store `demo:` followed by the media ID. So a customer can receive one Link response and one Demo response on the same post, but not two of either. A later comment from that customer on that post, in the same flow, gets neither a public reply nor a DM. Retries of the owning comment are still governed by its individual delivery reservations. These claims begin with this release. Older reservations preserve comment-level deduplication but lack the author and post IDs needed to backfill customer-level history.

The `reservations` table has a composite primary key `(comment_id, action)` and stores `status`, `created_at`, and `updated_at`. Public and private actions reserve independently. `reserve()` checks for an existing row and inserts only when absent. Both SQLite operations are synchronous and do not yield, preventing another reservation from interleaving within the object. SQL failures throw before a send can proceed.

An existing row blocks another send regardless of whether its status is `reserved`, `sent`, or `failed_uncertain`. Reservations never expire. This provides at-most-one application send attempt per comment/action, rather than guaranteed delivery: interruption after reservation can prevent a send, and network ambiguity can leave an uncertain result. Manual recovery must examine the real external outcome first.

If a concurrent webhook finds a private send still reserved, it leaves the public action to the first request. The ledger does not deduplicate eligibility lookups or Slack reports. Repeated webhooks can incur those operations while Instagram sends remain blocked.

## Diagnostics, health, and Slack

`webhook_status` stores aggregate stage counts, last-seen timestamps, and cumulative extracted-comment counts. Stages are `received`, `verified`, `rejected_signature`, `invalid_json`, `invalid_payload`, `oversized`, and `missing_secret`. Diagnostic failures are caught and logged so they do not independently block ingestion. Counters are scheduled asynchronously and may lag an immediate health request.

`GET /health` reads those aggregates through the same ledger and reports the service name, log version, time, trigger, delivery mode, binding/credential presence, and readiness gate. `ok: true` means the health handler responded; inspect `webhook.status` and configuration fields separately. No credential values are returned. Presence checks do not prove successful external authentication.

When Slack is enabled, the bot posts each report to the single channel in `notifications.slack.channel`. A failed post is logged and does not block Instagram replies. Reports include the comment text, available author and timestamp, keyword outcome (`Matched`, `Matched (Demo)` or `No match`), selected replies, delivery states, and errors with their stage. Reports include an Instagram comment link when a validated direct permalink is available. A post permalink helps the reader locate the comment if a direct link is unavailable. If Meta refuses the lookup and the webhook contained neither link, the report shows the lookup error.

Application logs record IDs, states, and errors. The webhook health endpoint reports local configuration and library readiness. It does not validate external API credentials.

## Validation and operational limits

Run `npm test`. The suite bundles the Worker and executes it in Miniflare with real local SQLite and mocked outbound API responses. It checks successful and failed ingestion, library validation and rollback, delivery guards, duplicate handling, Slack fan-out and failure links, configuration switches, concurrent reservations, and persistence across runtime restart. The Demo tests cover any letter case, sentences, spelling variants, full-width letters, hashtags, ignored `@mentions` and URLs, separate tracking from Link, and the whole-word rule. The permanent end-to-end regression for Link sends repeated signed webhooks for one comment with `link` in a sentence, verifies one attempt per enabled channel, checks both persisted `sent` records, and confirms other comments send neither action. Temporary compiled variants exercise configuration switches without editing the checked-in configuration. No production credentials or real messages are involved.

External authentication, model availability, Meta permissions, rate limits, and deployed Cloudflare migrations require separate integration verification. There is no durable processing queue, automatic retry/backoff, reservation expiry, or recovery API. Background work remains subject to Workers execution limits. The Worker validates the webhook envelope and change lists before processing signed JSON. Link and public-promise checks are deliberately preserved heuristics.
