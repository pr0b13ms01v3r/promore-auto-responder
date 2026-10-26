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
