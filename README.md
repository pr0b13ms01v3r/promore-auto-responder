# Promore Auto Responder

A Cloudflare Worker that replies to Instagram comments for `@promore.cosmetics`. This page explains what the system does, how it is built and deployed, how to run and test it, how to change it safely, and how to find out why a comment did not get a reply.

Deeper detail on the code paths (request lifecycle, delivery guards, ledger) is in [Working.md](Working.md). Where this page and the code disagree, the code and its tests are right.

**Contents:** 1 What it does · 2 Architecture · 3 How a comment is handled · 4 Environments and deployment · 5 Credentials · 6 Configuration · 7 Running and testing locally · 8 Operating and troubleshooting · 9 Maintenance tasks · 10 Edge cases handled · 11 Known limitations · 12 Security notes

## 1. What it does

A Cloudflare Worker for the Instagram account `@promore.cosmetics`. When a customer comments on a Promore post, Meta sends the Worker a webhook. If the comment matches a trigger, the Worker:

1. sends the customer a **private DM** (Instagram "private reply" to the comment) containing a link,
2. posts a **public reply** under the comment (with a "check your DMs" line if the DM went through),
3. posts a **report to Slack** (`vertical-tech-ai-auto`) with the comment, the replies and the outcome.

There are two triggers:

| Trigger | Matches | Public reply and DM come from | Link sent |
| --- | --- | --- | --- |
| **Link** | whole word `link` (any case) | 200 public + 200 DM templates in the stored reply library | magnetic nail paints collection |
| **Demo** | whole word `demo`, plus a few variants (section 6) | 5 public + 5 DM texts in `config/automation.json` | a YouTube demo video |

**What is the reply library?** It is the pool of ready-written replies for the Link flow: 200 public replies and 200 DM texts (the DMs contain a `{link}` placeholder that the Worker fills in). For each comment the Worker picks one of each, and the same comment always gets the same texts. A copy of all 200 + 200 is in [config/reply-library.seed.json](config/reply-library.seed.json). The library the Worker actually uses is stored in Cloudflare, so `/health` shows only its size and version date, not the texts. Section 9 explains how it is changed.

If one comment matches both, **Demo wins**. The brand account's own comments are always ignored.

## 2. Architecture

```
 Customer comments on Instagram
          │
          ▼
   Meta webhook ──POST /webhook (signed)──►  Cloudflare Worker  (src/index.js)
                                                │
                    ┌───────────────────────────┼──────────────────────────┐
                    ▼                           ▼                          ▼
        Durable Object (SQLite)          Instagram Graph API          Slack API
        src/promore-comment-ledger.js    graph.instagram.com v25.0    chat.postMessage
        - reply library                  - comment lookup             → vertical-tech-ai-auto
        - reservations (dedupe)          - private reply (DM)
        - post_responses (dedupe)        - public reply
        - webhook counters
```

- **Runtime:** Cloudflare Workers, one Worker named `promore-auto-responder`, plain JavaScript (ES modules), no framework.
- **State:** one SQLite-backed Durable Object class `PromoreCommentLedger`. It stores the reply library, which comments were already answered, and webhook counters.
- **No queue, no cron.** Everything happens when a webhook arrives. Work after the HTTP 200 runs in `ctx.waitUntil`.
- **No AI in production.** OpenAI is only used by an optional maintenance script that generates reply libraries (section 9).

| File | Role |
| --- | --- |
| `src/index.js` | Routes, signature check, comment extraction, trigger matching, Meta calls, Slack report, `/health`. |
| `src/promore-comment-ledger.js` | The Durable Object: reply library, reservations, per-customer-per-post claims, webhook counters. |
| `src/reply-library.js` | Validates and selects replies (`selectReplies` for Link, `selectDemoReplies` for Demo). |
| `config/automation.json` | Triggers, links, delivery switches, Slack channel, the whole `demo` block. |
| `config/reply-library.seed.json` | Starter library used only when the Durable Object is empty. |
| `scripts/refresh-replies.js` | Generate, publish or roll back a reply library (uses OpenAI, manual only). |
| `tests/` | Integration tests that run the real Worker in Miniflare with mocked Meta and Slack. |

## 3. How a comment is handled

Full detail is in [Working.md](Working.md). In short, for each comment event:

1. Verify the `x-hub-signature-256` HMAC and parse the payload. Return 200 quickly.
2. Skip comments from ignored usernames (`promore.cosmetics`) or from the sending account.
3. Decide the flow: Demo if the Demo trigger matches, else Link if the Link trigger matches, else skip (Slack still gets a "No match" report).
4. Pick replies. The choice is a hash of the comment ID, so a repeated webhook picks the same texts.
5. In **live** mode, run the eligibility checks: right account, a normal `comments` event (not `live_comments`), the comment is looked up on Meta, it is under 7 days old, and the author and post IDs are known.
6. **Claim** the response for this customer on this post. If this customer already has a response on this post (for the same flow), stop. This is the "one reply per person per post" rule.
7. **Reserve and send the DM**, then **reserve and send the public reply**. Each send reserves `(comment_id, action)` first. Reservations never expire, so there is at most one attempt per comment and action. An unclear failure becomes `failed_uncertain` and is never retried automatically.
8. Post the Slack report.

## 4. Environments and where things live

| Thing | Value |
| --- | --- |
| Code | GitHub: `pr0b13ms01v3r/promore-auto-responder`, branch `main` |
| Production Worker | `promore-auto-responder` on the Cloudflare account that owns it (the developer-hrishikesh account) |
| Health URL | https://promore-auto-responder.developer-hrishikesh.workers.dev/health |
| Webhook URL (given to Meta) | `https://promore-auto-responder.developer-hrishikesh.workers.dev/webhook` |
| Slack channel | `vertical-tech-ai-auto`, posted by the Slack app "Promore Auto Responder" (the app must be a member of the channel) |
| Instagram API | `https://graph.instagram.com/v25.0` |

There is no separate staging Worker. Local development uses Miniflare with mocked outbound calls.

### Deployment

**Pushing to `main` deploys to production.** Cloudflare Workers Builds is connected to the GitHub repo and deploys a few minutes (about 90 seconds in practice) after the push.

**This section is for developers who change the code or the config.** If you only want to understand the project, you can skip it.

How to make a change safely. Do every step in a terminal opened in the project folder, the one that contains `package.json` (see section 7 for setup):

1. **Get the latest code and make a branch:**
   ```sh
   git checkout main
   git pull
   git checkout -b my-change      # use any short name that describes the change
   ```
2. **Make your change** in `src/`, `config/` or the docs.
3. **Run the tests locally** and check they pass (what to expect is in section 7):
   ```sh
   npm test
   ```
4. **Commit and push your branch:**
   ```sh
   git add <the files you changed>
   git commit -m "Describe the change"
   git push -u origin my-change
   ```
5. **Open a pull request** on GitHub (the link appears in the `git push` output) and merge it into `main`. Merging deploys to production.
6. **Check it deployed.** Wait about two minutes, then open the health URL above. Section 8 explains what to look for.

To roll back, revert the commit on `main` and push. A manual deploy from a Cloudflare-authenticated machine is `npm run deploy`.

You need **write access** to the GitHub repo to push. Git on Windows uses Git Credential Manager, so make sure it holds the right GitHub account before pushing.

### Routes

| Route | Purpose |
| --- | --- |
| `GET /health` | Worker version, webhook diagnostics, library state and counts, delivery prerequisites. |
| `GET /webhook` | Meta's subscription handshake. |
| `POST /webhook` | Validates and acknowledges the event, then processes comments in the background. |
| `PUT /admin/reply-library` | Validates and publishes both reply lists (bearer token). |
| `POST /admin/reply-library/rollback` | Restores the previous library (bearer token). |

## 5. Credentials

Stored as Cloudflare Worker secrets. Never commit them. Locally use an ignored `.dev.vars` file.

| Secret | Purpose |
| --- | --- |
| `META_VERIFY_TOKEN` | Used when Meta verifies the webhook subscription (`GET /webhook`). |
| `META_APP_SECRET` | Verifies the signature of every incoming webhook. |
| `META_IG_ACCESS_TOKEN` | Instagram token used for all Graph API calls. |
| `META_IG_USER_ID` | The Instagram account that sends replies. Also used to skip its own comments. |
| `META_IG_WEBHOOK_ACCOUNT_ID` | The account ID Meta puts in webhook entries. It can differ from `META_IG_USER_ID`, and they are checked separately. |
| `SLACK_BOT_TOKEN` | Slack bot token, needs `chat:write`. |
| `SLACK_USER_ID` | Not used for reports any more. Kept only so old setups do not break. |
| `REPLY_LIBRARY_ADMIN_TOKEN` | Bearer token for the library admin routes. |

**The Instagram token expires.** When it does, replies stop and Slack reports show Meta error code 190. Generate a new token in Meta for Developers (Instagram API setup for the Promore account) and update the secret: `npx wrangler secret put META_IG_ACCESS_TOKEN`. Do not paste tokens into chat tools or commit them.

Meta app setup (confirm the exact screens in the Meta dashboard): the webhook callback is the `/webhook` URL above with `META_VERIFY_TOKEN`, subscribed to the Instagram `comments` field. The token needs permission to read and manage comments and to send messages.

## 6. Configuration reference (`config/automation.json`)

| Key | Meaning |
| --- | --- |
| `enabled` | `false` stops all comment processing and Slack reports. Webhook verification and `/health` keep working. |
| `ignoredCommenterUsernames` | Usernames to ignore (the brand account). |
| `trigger` | Link trigger: `keywords`, `caseSensitive`, `match` (`whole_word`, `exact` or `substring`). |
| `delivery.mode` | `live` sends to Instagram. `dry-run` only drafts and reports. |
| `delivery.allowPublicReplies` / `allowPrivateReplies` | Switch each channel on or off. |
| `links.catalog` | Approved URLs for the Link flow. The first entry whose keyword appears in the comment wins, else `defaultId`. |
| `notifications.slack` | `enabled` and the `channel` name. |
| `demo.trigger` | Demo keywords. `ignoreTagsAndUrls: true` means `@mentions` and web addresses are ignored before matching (a `#` is treated as a space, so `#demo` matches), and text is normalised (NFKC) so full-width letters match. |
| `demo.url` | The demo video link sent in the DM. Must be `https`. |
| `demo.publicReplies` / `demo.privateReplies` | Reply texts. Public ones must contain no URL and no "we sent you a DM" wording. DMs must contain `{link}` once. |

Changing config means a code change, so it goes through git and deploys like any other commit.

Matching rules (`matchesTrigger` in `src/index.js`):
- Whole word means the keyword is not touching a letter or digit. `demo!`, `demo.thanks` and "is there a demo of this?" match. `demographic` does not.
- Demo variants currently listed: demo, demos, demoo, demooo, demonstration, डेमो.
- The @mention/URL stripping applies only where `ignoreTagsAndUrls` is set (Demo). The Link trigger does not have it, so `@link_xyz` currently triggers Link.

## 7. Running and testing locally

Requirements: Node.js 24 and npm (check with `node -v`).

Run these commands in a terminal opened **inside the project folder**, the one that contains `package.json`. In VS Code that is Terminal, then New Terminal, after opening the folder. Run `npm ci` once to install the dependencies. `npm test` builds the Worker and runs the tests in about a minute. Nothing is sent to Instagram or Slack.

```sh
npm ci
npm test               # builds the Worker and runs it in Miniflare, no real Meta or Slack calls
npm run dev -- --local # local Worker; put secrets in an ignored .dev.vars
```

- Wrangler keeps local state in the ignored `.wrangler/` folder. Set `CLOUDFLARE_CF_FETCH_ENABLED=false` to skip its optional request-metadata fetch and `WRANGLER_SEND_METRICS=false` to turn off telemetry.
- `tests/worker.test.js`: 17 tests covering routing, signatures, matching, delivery guards, duplicate handling, concurrency, restart persistence, Slack failure handling and the Demo flow (including tags, URLs and variants).
- `tests/refresh-replies.test.js`: one test currently **fails on Windows** because it passes a `C:` path as an ESM URL. It is an existing problem in the test setup and unrelated to the Worker.
- Tests use real local SQLite and mocked outbound requests. A helper `worker(t, options)` builds a Worker; `w.comment(id, text, extra)` sends a signed webhook; `w.sends()` lists the Meta POSTs; the option `authorForComment` gives each comment its own author, which you need when sending several matching comments on the same post (otherwise the one-per-person rule blocks them).

## 8. Operating and troubleshooting

The health check and the "I commented and got nothing" checklist are for anyone. The sections after them (checking Instagram, statuses, things that must not change) are for developers.

### Health check
`GET /health` returns JSON. Look at:
- `deliveryMode: "live"` and `sendingEnabled: true` (prerequisites present, library ready; this does **not** test the Meta token).
- `webhook.events.verified.lastSeen` and `commentEvents`: the last time Meta delivered a valid event, and how many comment events there have been in total.
- `replyLibrary.status: "ready"` with 200 public and 200 private replies.
- `trigger` and `demoTrigger`: the live trigger settings. After a deploy, `demoTrigger` shows the new keywords, which is how you confirm a deploy finished.

### "I commented and got nothing"
Work through these in order:
1. **Is it the brand account?** Comments from `@promore.cosmetics` are ignored on purpose. Test from another account.
2. **Did the webhook arrive?** Compare `/health` `verified.lastSeen` with the time of the comment. If it did not move, Meta did not deliver the event (check the Meta webhook subscription and the token; events can also be delayed). The Worker code is not involved in that case.
3. **Does the text match?** See section 6. An @mention or a URL does not count for Demo (a hashtag does).
4. **Same person, same post?** Each customer gets one response per flow per post. A second matching comment on the same post is skipped by design.
5. **Comment older than 7 days?** Meta only allows a private reply within 7 days.
6. **Is it a post published by another account?** Posts published by an influencer or any other account (even in collaboration with Promore) get no reply and no DM, because the access token only covers Promore's own account.
7. **Read the Slack report.** It shows "Matched" or "No match", the status of the public reply and the DM, and the failed stage with the error. Meta errors read like `Meta HTTP 400, code=…`.
8. **Token expired?** Code 190 means regenerate the Instagram token (section 5).
9. **Check the logs.** Cloudflare dashboard, Workers, `promore-auto-responder`, Logs. Useful events: `meta_action_outcome`, `duplicate_skipped`, `repeat_customer_comment_skipped`, `decision_failed`, `comment_skipped`.

### Checking what really happened on Instagram
The Graph API can list comments and the brand's replies without sending anything. Read the account's recent media (`/me/media`), then `/{media-id}/comments?fields=id,text,timestamp,from{username},replies{id,text,timestamp}`. Replies written by the brand account come back **without** a `username` or `from`, so a reply with no author is ours. This shows public replies only; DMs cannot be seen through this API. Use a token held in your own terminal environment, never in a file or in chat.

### Statuses you may meet
- `sent`: Meta confirmed the message ID.
- `failed_uncertain`: the call failed in a way that may or may not have posted. **Check Instagram manually before doing anything.** The reservation stays and blocks automatic retries.
- `reserved` for a long time: the Worker stopped between reserving and finishing. Same advice.
- `duplicate`: this comment, action or customer-on-post was already handled.

### Things that must not change
- The Durable Object name `promore-comment-actions-test-v2` in `commentLedger()`. Despite the name it is the **production** ledger. Changing it points the Worker at an empty database and loses all history, so customers could get duplicate replies.
- The binding name, class name, migration tag and table schemas in `wrangler.jsonc` and the ledger.

## 9. Maintenance tasks

This section is for developers who change the code, the config or the reply texts.

**Reply library (Link flow).** The 200+200 reply texts live in the Durable Object, not in the code. `config/reply-library.seed.json` is only the starter used when the store is empty. To replace the library, use `npm run replies -- generate <file>` (needs `OPENAI_API_KEY`, makes two OpenAI requests), review the output, then `npm run replies -- publish <file>` with `REPLY_LIBRARY_WORKER_URL` and `REPLY_LIBRARY_ADMIN_TOKEN` set. `npm run replies -- rollback` restores the previous version. Details are in the README.

**Demo replies.** Edit `demo.publicReplies` and `demo.privateReplies` in the config and deploy. There is no admin route for them.

**Adding a new trigger word or flow.** Follow how Demo was added:
1. Add a block to `config/automation.json` (trigger, url, public and private replies).
2. In `processComments` (`src/index.js`) decide the flow from the comment text and pass it as `report.flow`.
3. Add a selector like `selectDemoReplies` in `src/reply-library.js`.
4. Add the new flow name to the allowed scopes in `claimPostResponse` in the ledger. This keeps each flow's one-per-person-per-post claim separate. Existing Link rows use the bare media ID, so they stay valid.
5. Add a test next to the Demo test in `tests/worker.test.js`, then `npm test`.

## 10. Edge cases that are handled

Each item below is implemented in the code and covered by a test in `tests/worker.test.js` unless it says otherwise. Section 11 lists what is not handled.

**Which comments trigger a reply**
- A comment gets a reply if it contains the keyword (for example "demo" or "link") anywhere, as a separate word, in any letter case. `Demo`, `DEMO please`, `demo!` and `can I get a demo?` all match. Words that only contain it, such as `demographic` or `blinking`, do not.
- Demo also matches `demos`, `demoo`, `demooo`, `demonstration` and `डेमो`, and full-width letters such as `Ｄｅｍｏ`.
- Demo ignores text inside `@mentions` and web addresses, so `@demo_store`, `demo.com` and `https://example.com/demo` do nothing. A hashtag counts as the word, so `#demo` gets a reply.
- Comments from `@promore.cosmetics` are ignored, whether the webhook or the Meta lookup identifies them.
- Comments that match nothing still get a "No match" line in Slack.

**Webhook safety**
- A webhook with a missing or wrong signature is rejected (401). A body over 1 MiB is rejected (413). Invalid JSON or an invalid payload shape is rejected (400). A missing app secret returns 503.
- A webhook for a different Instagram account than the configured one is not answered.
- `live_comments` events are read but never answered (Meta needs separate eligibility for live).
- Meta's subscription handshake (`GET /webhook`) checks the verify token.

**Whether it is safe to send**
- A comment older than 7 days is not answered, because Meta only allows a DM within 7 days.
- If the author ID or the post ID is missing, nothing is sent, because it could not be deduplicated safely.
- If the Meta access token, user ID or database is missing, nothing is sent and the Slack report says why.
- If the comment lookup fails, for example after Meta rejects the token (code 190), the Slack report still contains the comment and post links.
- A failed post-shortcode lookup does not stop processing.

**No duplicate replies**
- Every send is reserved in the database before the API call. Repeated webhooks for the same comment send once. This holds when many webhooks arrive at the same time and after the Worker restarts.
- One response per customer per post, for each flow. A second comment from the same person on the same post is skipped. The same person can still get an answer on a different post.
- Demo and Link are tracked separately, so a person can get one of each on the same post.
- If another webhook is still sending the DM, this one leaves the public reply to it.
- A reservation never expires. If Meta's answer is unclear (error, timeout, or no message ID returned), the status becomes `failed_uncertain` and nothing retries it automatically.

**Wording of the public reply**
- "Check your DMs" is added only after Meta confirms the DM was sent. If the DM failed or was not confirmed, the base public reply goes out alone.
- If the DM was already sent earlier, a repeat webhook can still post the public reply with the confirmation, without sending the DM again.
- A public reply is never sent if it contains a link or says "we sent you a DM". The "check your DMs" line is added only after the DM is confirmed.

**Configuration switches**
- `enabled: false` stops all processing and Slack reports.
- `delivery.mode: "dry-run"` drafts replies and reports them without sending.
- Public replies and DMs can each be switched off.
- If Slack fails, replies still go out. A missing Slack channel setting is logged and nothing else happens.

**Reply library**
- A library is validated before it goes live (counts, length, duplicates, link placeholders). Publishing needs the admin token. Rollback restores the previous version. The stored library survives deployments.

## 11. Known limitations and open items

- **Link trigger has no tag filtering.** `@link_xyz` and similar can trigger Link. The same `ignoreTagsAndUrls` option could be turned on for it.
- **Closed or failing DMs.** If the DM fails, the public reply goes out without the DM line and the customer never receives the link. Dedupe blocks a retry. A fallback wording in the public reply is not built.
- **Replies to replies.** A "demo" typed as a reply under another comment is treated like a normal comment. The public reply may be rejected by Instagram while the DM works. This has not been tested live.
- **Burst traffic.** There is no queue. A viral post could send many comments in one batch, and background work has a time limit. Comments cut off after reserving are not retried.
- **No spam cap per customer.** One person commenting "demo" on many posts gets a DM for each.
- **No token-expiry alert.** An expired Instagram token shows up as per-comment errors in Slack and nowhere else. `/health` does not test the token.
- **Posts published by other accounts.** Comments on posts an influencer or other account published, including collaborations with Promore, get no public reply and no DM. The Instagram access token only covers the Promore account, so the responder works only on posts published by `@promore.cosmetics`.
- **Live stream comments** are received but never answered, by design.
- **Language.** Replies are English only. Variants beyond the keyword list (for example `d3mo`) do not match.
- **DM window.** Meta allows a private reply only within 7 days of the comment, and one private reply per comment.
- **The Windows path failure** in `tests/refresh-replies.test.js` (section 7).

## 12. Security notes

- Webhook payloads are accepted only with a valid HMAC signature and a body under 1 MiB.
- Outbound calls use `redirect: "manual"`. Slack text is escaped and length-limited.
- The admin routes (`/admin/reply-library`) need the bearer token, compared in constant time.
- `.gitignore` excludes `.env*` and `.dev.vars*`. A local file named `.env.ig-token` exists in the working folder of the original developer's machine and, despite its name, holds an **OpenAI key**, not an Instagram token. It is not in git. Rotate that key if it has been shared, and do not reuse that file name for credentials.
- Customer comment text and usernames appear in Slack reports. Treat them as personal data, and keep any exports outside the repository.
