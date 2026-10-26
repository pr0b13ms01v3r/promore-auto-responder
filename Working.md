# How Promore Auto Responder works

## Project structure

| File | Responsibility |
| --- | --- |
| `src/index.js` | HTTP routing, signature validation, comment extraction, keyword matching, joint AI drafts, Instagram delivery, Slack reporting, and health checks. |
| `src/promore-comment-ledger.js` | SQLite-backed reservation and webhook diagnostic RPC methods. |
| `src/logging.js` | Shared log version and structured logging helper. |
| `config/automation.json` | Brand instructions, triggers, links, delivery switches, and Slack switch. |
| `wrangler.jsonc` | Worker entry point, compatibility date, observability, Durable Object binding, and migration. |
| `tests/worker.test.js` | Local Worker integration tests with intercepted outbound requests and disposable storage. |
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
    F --> H{Automation enabled and keyword matches?}
    H -->|Disabled| I[Stop processing]
    H -->|No match| J[Slack skip report and log]
    H -->|Match| K[OpenAI drafts both replies]
    K --> L[Sanitize public URL]
    L --> M{Live mode and delivery prerequisites?}
    M -->|No| N[Draft or missing-prerequisite outcome]
    M -->|Yes| O[Check account and comment eligibility]
    O --> P[Reserve and attempt private action]
    P --> Q[Reserve and attempt public action]
    N --> R[Slack outcome report and log]
    Q --> R
```

`GET /webhook` implements Meta's subscription handshake. It requires `hub.mode=subscribe`, the configured verification token, and a nonempty challenge. The token comparison examines all bytes when lengths match.

For POST requests, the Worker first schedules the `received` counter. It requires `META_APP_SECRET`, reads the raw body, enforces a 1 MiB limit, and verifies `x-hub-signature-256`. The header must contain `sha256=` followed by 64 hexadecimal digits. HMAC is calculated over the original bytes before JSON parsing.

Valid JSON is inspected for `entry[].changes[]` with `field` equal to `comments` or `live_comments`, a string `value.text`, and a nonempty `value.id`. Each extracted comment contains its ID, text, media ID, optional permalink, entry account ID, and event field. The extracted list is reused for diagnostics and processing.

`ctx.waitUntil` runs processing and diagnostic writes beyond the HTTP response. An accepted webhook returns 200 before downstream work completes. Comments within a payload are processed sequentially; concurrent webhook requests can still overlap.

## Trigger and link selection

When `enabled` is false, processing stops before keyword checks or notifications. Otherwise each comment is checked against the configured keywords. Case-insensitive matching lowercases the source and keyword. Substring mode accepts any occurrence; whole-word mode requires the neighboring characters to be absent or outside ASCII letters and digits. For example, `LINK!` matches the default trigger, while `blinking` does not. Underscores and non-ASCII letters count as boundaries under this existing rule.

Unmatched comments generate a skip log and, when enabled and configured, a Slack report. They do not call OpenAI or send Instagram messages. A Meta media lookup can still run to enrich the post shortcode.

Link selection chooses the first catalog entry whose keyword appears anywhere in the comment, ignoring case. Without a match, it uses the entry matching `links.defaultId`. This is separate from the trigger check. A valid default catalog entry is required.

## OpenAI decision

Before drafting or reporting a skipped comment, post enrichment extracts the shortcode from an Instagram post/reel/TV permalink. If unavailable and a media ID and token exist, it fetches the media permalink from Instagram. Lookup failures are logged and do not stop processing. Slack displays a canonical post URL and shortcode, or an unavailable message.

A matching comment calls `https://api.openai.com/v1/responses` with the configured model, brand instructions, comment text, and selected approved URL. The request uses `store: false` and a strict JSON schema with three required fields:
- `publicReply`: public reply draft.
- `privateReply`: private message draft.
- `reason`: explanation of the decision.

Every keyword match requests both drafts in this single API call. The Worker sets `action` to `both` after parsing; AI output cannot select a channel or skip a match. A missing API key, HTTP error, missing structured output, or invalid output JSON enters the per-comment failure handler. Delivery remains subject to configuration and eligibility.

Before delivery, a public draft containing `http://`, `https://`, or `www.` is cleared and `publicLinkBlocked` is set for reporting. Both actions remain requested; delivery substitutes the public fallback and retains the private draft.

## Instagram delivery

Only `delivery.mode === "live"` invokes delivery. The initial readiness gate requires the Meta access token, sending user ID, expected webhook account ID, and Durable Object binding. Missing prerequisites produce `not_sent` results. This gate does not validate credentials, permissions, the AI key, or comment eligibility.

Both channels are requested for every matching comment. Before delivery, the Worker requires:

1. Numeric comment and configured account IDs of 1–64 digits.
2. Exact equality between the webhook entry account and `META_IG_WEBHOOK_ACCOUNT_ID`.
3. A regular `comments` event. `live_comments` can be ingested and drafted but cannot be delivered.
4. An Instagram lookup of the comment using Graph API `v25.0`, returning the expected ID and a timestamp.
5. A non-self comment when the author ID is available.
6. A parseable timestamp younger than seven days and no more than five minutes into the future.

The eligibility check applies before either requested action, even when configuration permits only public replies. It is a local guard and does not replace Meta's permission or policy enforcement.

Private delivery runs first when requested and allowed. A draft must be nonempty, at most 1,000 characters, include the exact selected URL, and have no additional HTTP(S) URL after that URL is removed. Otherwise a fixed message containing the selected URL is used.

Public delivery runs when requested and allowed. Empty, oversized, or URL-bearing drafts fall back to `Thanks for your comment! 💖`. Unless the private action returned `sent`, public text matching the existing delivery-promise pattern (`sent`, `check your dm`, `in your dm`, `inbox`, or `messaged you`) also falls back. This pattern is heuristic, not complete natural-language validation.

Each send reserves its comment/action pair before the API call:

| Action | Endpoint | Body |
| --- | --- | --- |
| Private | `/{META_IG_USER_ID}/messages` | `recipient.comment_id` and `message.text` |
| Public | `/{comment_id}/replies` | `message` |

Successful API calls are marked `sent`. API errors or failures while marking success enter the failure path and attempt to mark `failed_uncertain`. If the outcome write itself fails, processing reports an error; the original reservation still blocks retries. Private failures returned as `failed_uncertain` do not automatically prevent the separate public action, but the public promise guard still applies.

## Persistent deduplication

All application ledger lookups deliberately use the existing Durable Object identity `promore-comment-actions-test-v2`. Despite its historical name, changing it would select a different store and lose access to existing deduplication history. The binding name, class name, migration tag, table schemas, and identity are preserved.

The `reservations` table has a composite primary key `(comment_id, action)` and stores `status`, `created_at`, and `updated_at`. Public and private actions reserve independently. `reserve()` checks for an existing row and inserts only when absent. Both SQLite operations are synchronous and do not yield, preventing another reservation from interleaving within the object. SQL failures throw before a send can proceed.

An existing row blocks another send regardless of whether its status is `reserved`, `sent`, or `failed_uncertain`. Reservations never expire. This provides at-most-one application send attempt per comment/action, rather than guaranteed delivery: interruption after reservation can prevent a send, and network ambiguity can leave an uncertain result. Manual recovery must examine the real external outcome first.

The ledger does not deduplicate OpenAI requests, eligibility lookups, or Slack reports. Repeated webhooks can incur those operations while Instagram sends remain blocked.

## Diagnostics, health, and Slack

`webhook_status` stores aggregate stage counts, last-seen timestamps, and cumulative extracted-comment counts. Stages are `received`, `verified`, `rejected_signature`, `invalid_json`, `oversized`, and `missing_secret`. Diagnostic failures are caught and logged so they do not independently block ingestion. Counters are scheduled asynchronously and may lag an immediate health request.

`GET /health` reads those aggregates through the same ledger and reports the service name, log version, time, trigger, delivery mode, binding/credential presence, and readiness gate. `ok: true` means the health handler responded; inspect `webhook.status` and configuration fields separately. No credential values are returned. Presence checks do not prove successful external authentication.

When Slack is enabled and its token and recipient are present, each report opens a DM with `conversations.open` and sends a message through `chat.postMessage`. Reports include the comment text, post location, decision drafts, guard results, delivery statuses, and any error. Text values are escaped for Slack and truncated. Unlike aggregate diagnostics, Slack reports intentionally include comment content and drafts. Slack failures are caught separately so they do not undo Instagram delivery or stop processing later comments.

Application logs retain their event names and version through `logging.js`. They record IDs, states, reasons, and errors rather than whole comment bodies or drafts. AI-generated reason text is still logged. The ledger reservation event now reports only the comment ID, action, creation result, and classification; redundant SQLite debugging fields were removed.

## Cleanup decisions and retained behavior

The cleanup removes unused Slack settings, an unread send-response flag, unused ledger return metadata, duplicate log construction, repeated ledger lookup code, the second comment-extraction pass, and an unnecessary link-match array. Reservation SQL no longer performs a redundant post-insert lookup or reports cumulative `rowsWritten` debugging metrics. The inherited Durable Object context is used directly.

Keyword modes, dry-run support, per-action switches, live-comment ingestion, guards, health fields, diagnostics, and the ledger remain because they are active behavior or supported configuration paths. The cleanup preserves the live configuration, database schema, and existing deduplication identity. Before production push, newer main-branch changes were merged: one AI call now drafts both mandatory channels, and reports use post shortcodes. These upstream behavior changes and their updated schema/instructions are retained and covered by regression tests.

## Validation and operational limits

Run `npm test`. The suite bundles the Worker and executes it in Miniflare with real local SQLite and mocked outbound API responses. It checks successful and failed ingestion, delivery guards, duplicates, failure isolation, configuration switches, concurrent reservations, and persistence across runtime restart. Temporary compiled variants exercise configuration switches without editing the checked-in configuration. No production credentials or real messages are involved.

External authentication, model availability, Meta permissions, rate limits, and deployed Cloudflare migrations require separate integration verification. There is no durable processing queue, automatic retry/backoff, reservation expiry, or recovery API. Background work remains subject to Workers execution limits. Signed payloads are expected to follow Meta's structure; valid JSON with malformed nested shapes is not comprehensively schema-validated. The body-size check runs after buffering. Link and public-promise checks are deliberately preserved heuristics. These are existing operational limits, not silently changed by the cleanup.
