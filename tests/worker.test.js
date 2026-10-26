import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { after, before, test } from "node:test";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";

const fixture = "local-test-fixture";
const approvedLink = "https://promorecosmetics.com/collections/magnetic-nail-paints";
let directory;
let bundle;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "promore-tests-"));
  execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "deploy", "--dry-run", "--outdir", directory], {
    cwd: resolve(import.meta.dirname, ".."),
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", XDG_CONFIG_HOME: directory },
    stdio: "pipe"
  });
  bundle = join(directory, "index.js");
});
after(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

async function worker(t, options = {}) {
  const calls = [];
  const decision = options.decision ?? { action: "both", publicReply: "Check your DMs!", privateReply: "Here: " + approvedLink, reason: "link request" };
  // Await background work in a test-only entry point; production keeps its
  // immediate webhook acknowledgment and ctx.waitUntil behavior.
  const entry = join(directory, basename(options.scriptPath ?? bundle, ".js") + "-entry.js");
  await writeFile(entry, `
    import worker from "./${basename(options.scriptPath ?? bundle)}";
    export { PromoreCommentLedger } from "./${basename(options.scriptPath ?? bundle)}";
    export default { async fetch(request, env) {
      const pending = [];
      const response = await worker.fetch(request, env, { waitUntil(promise) { pending.push(promise); } });
      await Promise.all(pending);
      return response;
    } };
  `);
  const mf = new Miniflare({ ...convertV4MiniflareOptions({
    name: "promore-test", rootPath: directory, modulesRoot: directory, modules: [{ type: "ESModule", path: entry }, { type: "ESModule", path: options.scriptPath ?? bundle }],
    compatibilityDate: "2026-10-26", cf: false,
    log: new Log(LogLevel.NONE),
    durableObjects: { PROMORE_COMMENT_LEDGER: { className: "PromoreCommentLedger", useSQLite: true } },
    bindings: {
      META_APP_SECRET: fixture, META_VERIFY_TOKEN: fixture,
      OPENAI_API_KEY: fixture, META_IG_ACCESS_TOKEN: fixture,
      META_IG_USER_ID: "123", META_IG_WEBHOOK_ACCOUNT_ID: "321",
      SLACK_BOT_TOKEN: fixture, SLACK_USER_ID: "U_LOCAL",
      ...options.bindings
    },
    outboundService: async request => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : null;
      calls.push({ url, body, method: request.method });
      if (url.host === "api.openai.com") {
        if (options.aiFailure) return Response.json({ error: { code: "test_failure", type: "test" } }, { status: 500 });
        return Response.json({ output: [{ content: [{ type: "output_text", text: JSON.stringify(decision) }] }] });
      }
      if (url.host === "slack.com") {
        if (options.slackFailure) return Response.json({ ok: false, error: "test_failure" });
        return Response.json({ ok: true, channel: { id: "D_LOCAL" } });
      }
      if (url.host === "graph.instagram.com") {
        if (url.searchParams.get("fields") === "permalink") return Response.json({ permalink: "https://www.instagram.com/reel/LOOKUP_123/" });
        if (request.method === "GET") return Response.json({ id: url.pathname.split("/").at(-1), timestamp: new Date().toISOString(), from: { id: "456" }, ...options.eligibility });
        if (options.metaFailure) return Response.json({ error: { code: 1 } }, { status: 500 });
        return Response.json({ id: "sent-fixture" });
      }
      throw new Error("Unexpected outbound request: " + url.host);
    }
  }), resourcePersistencePath: options.persist });
  t.after(() => mf.dispose());
  const fetch = (path, init) => mf.dispatchFetch("http://worker" + path, init);
  const health = async () => (await fetch("/health")).json();
  const post = async (body, signature) => {
    const response = await fetch("/webhook", {
      method: "POST", body,
      headers: { "x-hub-signature-256": signature ?? "sha256=" + createHmac("sha256", fixture).update(body).digest("hex") }
    });
    return response;
  };
  const comment = (id = "100", text = "Link", extra = {}) => post(JSON.stringify({ object: "instagram", entry: [{ id: extra.accountId ?? "321", changes: [{ field: extra.field ?? "comments", value: { id, text, media: extra.media } }] }] }));
  const sends = () => calls.filter(c => c.url.host === "graph.instagram.com" && c.method === "POST");
  return { mf, calls, fetch, health, post, comment, sends };
}

test("routing, health, subscription, HMAC, JSON, size limits, and diagnostics", async t => {
  const w = await worker(t);
  const h = await w.health();
  assert.equal(h.webhook.status, "available");
  assert.equal(h.sendingEnabled, true);
  assert.equal((await w.fetch("/missing")).status, 404);
  assert.equal((await w.fetch("/webhook", { method: "PUT" })).status, 405);
  assert.equal((await w.fetch("/webhook")).status, 403);
  const challenge = await w.fetch(`/webhook?hub.mode=subscribe&hub.verify_token=${fixture}&hub.challenge=hello`);
  assert.equal(challenge.status, 200);
  assert.equal(await challenge.text(), "hello");
  assert.equal((await w.post("{}", "sha256=" + "0".repeat(64))).status, 401);
  assert.equal((await w.post("{")).status, 400);
  assert.equal((await w.post("x".repeat(1024 * 1024 + 1))).status, 413);
  const accepted = await w.post('{"entry":[]}');
  assert.equal(await accepted.text(), "EVENT_RECEIVED");
  const events = (await w.health()).webhook.events;
  for (const stage of ["verified", "rejected_signature", "invalid_json", "oversized"]) assert.equal(events[stage].count, 1);
  assert.equal(events.received.count, 4);
  assert.equal(w.calls.length, 0);
});

test("matching, approved link selection, private-first sends, Slack report, and duplicates", async t => {
  const w = await worker(t);
  await w.comment("100", "LINK magnetic");
  assert.equal(w.sends().length, 2);
  assert.equal(w.sends()[0].url.pathname, "/v25.0/123/messages");
  assert.equal(w.sends()[0].body.message.text, "Here: " + approvedLink);
  assert.equal(w.sends()[1].url.pathname, "/v25.0/100/replies");
  const ai = w.calls.find(c => c.url.host === "api.openai.com");
  assert.ok(ai.body.input.includes(approvedLink));
  assert.deepEqual(ai.body.text.format.schema.required, ["publicReply", "privateReply", "reason"]);
  assert.equal(w.calls.filter(c => c.url.host === "api.openai.com").length, 1);
  const report = w.calls.find(c => c.url.pathname === "/api/chat.postMessage");
  assert.ok(report.body.text.includes("Instagram message sent"));
  await w.comment();
  assert.equal(w.sends().length, 2, "repeat webhook must not send twice");
  const count = w.calls.filter(c => c.url.host === "api.openai.com").length;
  await w.comment("101", "blinking");
  assert.equal(w.calls.filter(c => c.url.host === "api.openai.com").length, count);
  assert.equal(w.calls.filter(c => c.url.pathname === "/api/chat.postMessage").length, 3, "skips and duplicates still notify Slack");
});

test("public link guard keeps both actions and replaces the unsafe public draft", async t => {
  const w = await worker(t, { decision: { action: "both", publicReply: "Visit https://example.com", privateReply: "Here: " + approvedLink, reason: "test" } });
  await w.comment();
  assert.equal(w.sends().length, 2);
  assert.equal(w.sends()[0].url.pathname, "/v25.0/123/messages");
  assert.equal(w.sends()[1].body.message, "Thanks for your comment! 💖");
});

test("unapproved private URLs fall back to the approved link; AI cannot disable either channel", async t => {
  const w = await worker(t, { decision: { action: "both", publicReply: "Thanks!", privateReply: approvedLink + " https://example.com", reason: "test" } });
  await w.comment();
  assert.equal(w.sends()[0].body.message.text, "Here's the link you asked for: " + approvedLink);
  const publicOnly = await worker(t, { decision: { action: "public", publicReply: "I sent a DM", privateReply: "", reason: "test" } });
  await publicOnly.comment();
  assert.equal(publicOnly.sends().length, 2);
  assert.equal(publicOnly.sends()[0].body.message.text, "Here's the link you asked for: " + approvedLink);
  assert.equal(publicOnly.sends()[1].body.message, "I sent a DM");
});

test("uncertain Meta failures remain reserved and are not retried", async t => {
  const w = await worker(t, { metaFailure: true });
  await w.comment();
  assert.equal(w.sends().length, 2);
  assert.equal(w.sends()[1].body.message, "Thanks for your comment! 💖");
  await w.comment();
  assert.equal(w.sends().length, 2);
});

test("eligibility gates reject other accounts, live comments, self-comments, and expired comments", async t => {
  for (const options of [
    { extra: { accountId: "999" } }, { extra: { field: "live_comments" } },
    { eligibility: { from: { id: "123" } } },
    { eligibility: { timestamp: "2020-01-01T00:00:00Z" } }
  ]) {
    const w = await worker(t, options);
    await w.comment("100", "link", options.extra);
    assert.equal(w.sends().length, 0);
  }
});

test("missing credentials, AI errors, and Slack failures preserve isolation", async t => {
  const missing = await worker(t, { bindings: { META_APP_SECRET: "" } });
  assert.equal((await missing.post("{}")).status, 503);
  assert.equal((await missing.health()).webhook.events.missing_secret.count, 1);
  for (const options of [
    { bindings: { OPENAI_API_KEY: "" } }, { bindings: { META_IG_ACCESS_TOKEN: "" } },
    { aiFailure: true }
  ]) {
    const w = await worker(t, options);
    assert.equal((await w.comment()).status, 200);
    assert.equal(w.sends().length, 0);
  }
  const slack = await worker(t, { slackFailure: true });
  await slack.comment();
  assert.equal(slack.sends().length, 2);
});

test("dry-run and per-action flags remain supported configuration paths", async t => {
  const source = await readFile(bundle, "utf8");
  for (const [name, from, to, expected] of [
    ["dry", 'mode: "live"', 'mode: "dry-run"', 0],
    ["private-only", "allowPublicReplies: true", "allowPublicReplies: false", 1],
    ["public-only", "allowPrivateReplies: true", "allowPrivateReplies: false", 1],
    ["disabled", "enabled: true", "enabled: false", 0]
  ]) {
    assert.ok(source.includes(from), `bundle contains ${from}`);
    const scriptPath = join(directory, name + ".js");
    await writeFile(scriptPath, source.replace(from, to));
    const w = await worker(t, { scriptPath });
    await w.comment();
    assert.equal(w.sends().length, expected, name);
    if (name === "public-only") assert.equal(w.sends()[0].body.message, "Thanks for your comment! 💖");
  }
});

test("reservations remain exclusive under concurrency and survive runtime restart", async t => {
  const persist = join(directory, "ledger-state");
  const w = await worker(t, { persist });
  const bindings = await w.mf.getBindings();
  const ledger = bindings.PROMORE_COMMENT_LEDGER.get(bindings.PROMORE_COMMENT_LEDGER.idFromName("test-concurrent"));
  const results = await Promise.all(Array.from({ length: 12 }, () => ledger.reserve("900", "private")));
  assert.equal(results.filter(r => r.reserved).length, 1);
  assert.equal((await ledger.reserve("900", "public")).reserved, true);
  await ledger.mark("900", "private", "sent");
  await assert.rejects(ledger.reserve("invalid", "private"));
  await assert.rejects(ledger.reserve("901", "unknown"));
  await assert.rejects(ledger.mark("900", "private", "invalid"));
  await w.mf.dispose();
  const restarted = await worker(t, { persist });
  const restored = await restarted.mf.getBindings();
  const saved = restored.PROMORE_COMMENT_LEDGER.get(restored.PROMORE_COMMENT_LEDGER.idFromName("test-concurrent"));
  assert.equal((await saved.reserve("900", "private")).reserved, false);
  assert.equal((await saved.reserve("900", "public")).reserved, false);
});


test("post shortcodes use webhook links or media lookups without extra AI calls", async t => {
  const w = await worker(t);
  await w.comment("301", "Link", { media: { id: "400", permalink: "https://www.instagram.com/reel/DIRECT_123/" } });
  await w.comment("302", "Link", { media: { id: "401" } });
  await w.comment("303", "Nice!", { media: { id: "402" } });
  const reports = w.calls.filter(c => c.url.pathname === "/api/chat.postMessage");
  assert.ok(reports[0].body.text.includes("Post shortcode: DIRECT_123"));
  assert.ok(reports[1].body.text.includes("Post shortcode: LOOKUP_123"));
  assert.ok(reports[2].body.text.includes("Post shortcode: LOOKUP_123"));
  assert.equal(w.calls.filter(c => c.url.searchParams.get("fields") === "permalink").length, 2);
  assert.equal(w.calls.filter(c => c.url.host === "api.openai.com").length, 2);
  assert.equal(w.sends().length, 4);
});
