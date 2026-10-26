# Promore Auto Responder

Webhook ingestion + configurable keyword matching + OpenAI reply recommendations.

**All outbound messaging is disabled.** This is a dry-run implementation only.

## Configuration
Edit `config/automation.json`. Currently matches the whole word `link` without case sensitivity. Set `match` to `substring` to match within other words. AI chooses `public`, `private`, `both`, or `none` as an advisory recommendation. No sends occur.

## Cloudflare secrets
- `META_VERIFY_TOKEN`: custom webhook verification string
- `META_APP_SECRET`: Meta app secret for signature verification
- `OPENAI_API_KEY`: OpenAI API key, required to produce AI recommendations

Never commit secrets.

## Testing
Check `/health`, then comment `Link` on a Reel and inspect Worker logs for `dry_run_decision`. Comments not matching the trigger are ignored. No response is posted or sent.

## Before enabling sends
Add persistent comment-ID idempotency, rate-limit handling, per-action policy/eligibility checks for private replies, approved templates/links, and a kill switch. Verify Meta permissions and API behavior in the account's current app mode.

## Durable Object deduplication
The `PROMORE_COMMENT_LEDGER` binding uses the SQLite-backed `PromoreCommentLedger` class and `promore-ledger-v1` migration. The ledger atomically reserves each `comment_id + action` (public/private) before a future Meta send. Reservations never automatically expire; ambiguous outcomes require manual review. Cloudflare Logs record reservations and duplicates, but are not the deduplication store.

**Current status:** Instagram public replies and private DMs are still disabled. The reservation helper exists but is not yet called by a sending implementation. Do not enable sending without routing *every* Meta public/private API call through `reserveBeforeMetaSend` and marking outcomes. The ledger does not deduplicate Slack notifications.

After GitHub deployment, confirm `/health` and inspect deployment logs for a successful Durable Object migration. Verify the Cloudflare plan supports SQLite-backed Durable Objects.
