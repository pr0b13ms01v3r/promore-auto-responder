import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { after, before, test } from "node:test";
import { Miniflare, Log, LogLevel, convertV4MiniflareOptions } from "miniflare";

const fixture = "local-test-fixture";
const dmConfirmation = /(?:sent the link to your DMs|link just landed in your DMs|link is in your DMs|popped the link into your DMs|link is waiting in your DMs|Check your DMs for the link)[.!]$/i;
const approvedLink = "https://promorecosmetics.com/collections/magnetic-nail-paints";
const library = {
  publicReplies: Array.from({ length: 200 }, (_, index) => "Love your taste and your next nail mood number " + index + "!"),
  privateReplies: Array.from({ length: 200 }, (_, index) => "A little nail inspiration for your wishlist " + index + ": {link}")
};
const admin = { Authorization: "Bearer " + fixture };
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
    handleStructuredLogs: options.handleStructuredLogs,
    durableObjects: { PROMORE_COMMENT_LEDGER: { className: "PromoreCommentLedger", useSQLite: true } },
    bindings: {
      META_APP_SECRET: fixture, META_VERIFY_TOKEN: fixture,
      REPLY_LIBRARY_ADMIN_TOKEN: fixture, META_IG_ACCESS_TOKEN: fixture,
      META_IG_USER_ID: "123", META_IG_WEBHOOK_ACCOUNT_ID: "321",
      SLACK_BOT_TOKEN: fixture, SLACK_USER_ID: "U_LOCAL",
      ...options.bindings
    },
    outboundService: async request => {
      const url = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : null;
      calls.push({ url, body, method: request.method });
      if (url.host === "slack.com") {
        if (options.slackFailure === "all" || (options.slackFailure && options.slackFailure === body.channel)) return Response.json({ ok: false, error: "test_failure" });
        return Response.json({ ok: true, channel: { id: "D_LOCAL" } });
      }
      if (url.host === "graph.instagram.com") {
        if (options.metaAuthFailure) return Response.json({ error: { code: 190, type: "OAuthException" } }, { status: 401 });
        if (url.searchParams.get("fields") === "permalink") return Response.json({ permalink: "https://www.instagram.com/reel/LOOKUP_123/" });
        if (request.method === "GET") return Response.json({ id: url.pathname.split("/").at(-1), timestamp: new Date().toISOString(), from: { id: options.authorForComment ? options.authorForComment(url.pathname.split("/").at(-1)) : "456" }, ...options.eligibility });
        if (options.metaFailure) return Response.json({ error: { code: 1 } }, { status: 500 });
        if (url.pathname.endsWith("/messages")) {
          await options.beforeDm?.();
          return Response.json(options.missingReceipt ? {} : { message_id: "sent-dm-fixture" });
        }
        return Response.json({ id: "sent-fixture" });
      }
      throw new Error("Unexpected outbound request: " + url.host);
    }
  }), resourcePersistencePath: options.persist });
  t.after(() => mf.dispose());
  const fetch = (path, init) => mf.dispatchFetch("http://worker" + path, init);
  const health = async () => (await fetch("/health")).json();
  const publish = (value, headers = admin) => fetch("/admin/reply-library", {
    method: "PUT", headers, body: JSON.stringify(value)
  });
  if (!options.useStoredLibrary) {
    const result = await publish(library);
    assert.equal(result.status, 200, await result.text());
  }
  const post = async (body, signature) => {
    const response = await fetch("/webhook", {
      method: "POST", body,
      headers: { "x-hub-signature-256": signature ?? "sha256=" + createHmac("sha256", fixture).update(body).digest("hex") }
    });
    return response;
  };
  const comment = (id = "100", text = "Link", extra = {}) => post(JSON.stringify({ object: "instagram", entry: [{ id: extra.accountId ?? "321", changes: [{ field: extra.field ?? "comments", value: { id, text, from: extra.from, media: Object.hasOwn(extra, "media") ? extra.media : { id: "400", permalink: "https://www.instagram.com/p/DEFAULT_123/" }, permalink: extra.permalink } }] }] }));
  const sends = () => calls.filter(c => c.url.host === "graph.instagram.com" && c.method === "POST");
  return { mf, calls, fetch, health, post, comment, sends, publish };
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
  for (const invalid of ["null", '{"entry":[null]}', '{"entry":[{"changes":{}}]}']) {
    assert.equal((await w.post(invalid)).status, 400);
  }
  const accepted = await w.post('{"entry":[]}');
  assert.equal(await accepted.text(), "EVENT_RECEIVED");
  const events = (await w.health()).webhook.events;
  for (const stage of ["verified", "rejected_signature", "invalid_json", "oversized"]) assert.equal(events[stage].count, 1);
  assert.equal(events.invalid_payload.count, 3);
  assert.equal(events.received.count, 7);
  assert.equal(w.calls.length, 0);
});

test("matching, approved link selection, private-first sends, Slack report, and duplicates", async t => {
  const w = await worker(t);
  await w.comment("100", "Please send me the LINK!");
  assert.equal(w.sends().length, 2);
  assert.equal(w.sends()[0].url.pathname, "/v25.0/123/messages");
  assert.ok(library.privateReplies.some(template => template.replace("{link}", approvedLink) === w.sends()[0].body.message.text));
  assert.equal(w.sends()[1].url.pathname, "/v25.0/100/replies");
  const publicText = w.sends()[1].body.message;
  assert.ok(library.publicReplies.some(reply => publicText.startsWith(reply)));
  assert.match(publicText, dmConfirmation);
  const reports = w.calls.filter(c => c.url.pathname === "/api/chat.postMessage");
  assert.deepEqual(reports.map(c => c.body.channel), ["vertical-tech-ai-auto"]);
  assert.ok(reports.every(c => c.body.text.includes("*Private DM:* sent") && c.body.text.includes(publicText)));
  for (const report of reports) {
    assert.doesNotMatch(report.body.text, /\*(?:Comment ID|Media ID|Account ID|Event|Reply library|Delivery mode):\*/);
  }
  await w.comment();
  assert.equal(w.sends().length, 2, "repeat webhook must not send twice");
  await w.comment("101", "blinking");
  assert.equal(w.calls.filter(c => c.url.pathname === "/api/chat.postMessage").length, 3);
  assert.ok(w.calls.every(c => c.url.host !== "api.openai.com"));
});

test("Demo comments, in any letter case, get a public reply and the demo link by DM, tracked apart from Link", async t => {
  const w = await worker(t);
  const demoLink = "https://www.youtube.com/watch?v=ludGiZ3SXXE";
  await w.comment("200", "DEMO please");
  assert.equal(w.sends().length, 2);
  assert.equal(w.sends()[0].url.pathname, "/v25.0/123/messages");
  assert.ok(w.sends()[0].body.message.text.includes(demoLink));
  assert.ok(!w.sends()[0].body.message.text.includes("promorecosmetics.com"));
  assert.equal(w.sends()[1].url.pathname, "/v25.0/200/replies");
  assert.doesNotMatch(w.sends()[1].body.message, /https?:/);
  await w.comment("201", "demo");
  assert.equal(w.sends().length, 2, "same customer, same post: only one Demo response");
  await w.comment("202", "Link");
  assert.equal(w.sends().length, 4, "a Link comment is not blocked by an earlier Demo comment");
  assert.ok(w.sends()[2].body.message.text.includes(approvedLink));
  await w.comment("203", "demonstration");
  assert.equal(w.sends().length, 4, "demo must be a whole word");
});

test("Demo matches inside sentences and spelling variants, including hashtags, but not @mentions or web addresses", async t => {
  const w = await worker(t, { authorForComment: commentId => "7" + commentId });
  const should = ["is there a demo of this?", "Show me DEMOS pls", "demoo", "Ｄｅｍｏ", "need a demonstration", "डेमो चाहिए", "no demo.thanks", "#demo", "nice reel #Demo"];
  const shouldNot = ["@demo_store check this", "see demo.com", "https://example.com/demo", "demographic", "@a_demo.b nice"];
  let id = 300, expected = 0;
  for (const text of should) { await w.comment(String(id++), text); expected += 2; assert.equal(w.sends().length, expected, "should match: " + text); }
  for (const text of shouldNot) { await w.comment(String(id++), text); assert.equal(w.sends().length, expected, "should not match: " + text); }
});

test("library administration authenticates, validates both batches, preserves active state and rolls back", async t => {
  const w = await worker(t, { useStoredLibrary: true, persist: join(directory, "library-state") });
  const startup = await Promise.all([w.health(), w.health()]);
  const seed = startup[0].replyLibrary;
  assert.equal(startup[0].sendingEnabled, true);
  assert.equal(seed.status, "ready");
  assert.equal(seed.publicCount, 200);
  assert.equal(seed.privateCount, 200);
  assert.equal(startup[1].replyLibrary.version, seed.version);
  const starter = JSON.parse(await readFile(new URL("../config/reply-library.seed.json", import.meta.url), "utf8"));
  await w.comment();
  assert.ok(starter.privateReplies.some(text => text.replace("{link}", approvedLink) === w.sends()[0].body.message.text));
  assert.ok(starter.publicReplies.some(reply => w.sends()[1].body.message.startsWith(reply)));
  assert.match(w.sends()[1].body.message, dmConfirmation);
  assert.equal((await w.publish(library, {})).status, 403);
  assert.equal((await w.publish("x".repeat(600_000))).status, 413);
  assert.equal((await w.publish(library)).status, 200);
  const first = (await w.health()).replyLibrary;
  assert.equal(first.publicCount, 200);
  assert.equal(first.privateCount, 200);
  assert.equal(first.previousVersion, seed.version);
  for (const invalid of [
    { ...library, privateReplies: library.privateReplies.slice(1) },
    { ...library, publicReplies: library.publicReplies.toSpliced(0, 1, "Visit https://bad.example right now for more discovery") },
    { ...library, privateReplies: library.privateReplies.toSpliced(0, 1, "Here are two links {link} {link}") },
    { ...library, publicReplies: library.publicReplies.toSpliced(0, 1, library.publicReplies[1].toUpperCase()) }
  ]) assert.equal((await w.publish(invalid)).status, 400);
  assert.equal((await w.health()).replyLibrary.version, first.version);
  assert.equal((await w.publish(library)).status, 200);
  const second = (await w.health()).replyLibrary;
  assert.equal(second.previousVersion, first.version);
  assert.notEqual(second.version, first.version);
  await w.mf.dispose();
  const restarted = await worker(t, { useStoredLibrary: true, persist: join(directory, "library-state") });
  assert.equal((await restarted.health()).replyLibrary.version, second.version);
  const rollback = await restarted.fetch("/admin/reply-library/rollback", { method: "POST", headers: admin });
  assert.equal(rollback.status, 200);
  assert.equal((await restarted.health()).replyLibrary.version, first.version);
});

test("uncertain Meta failures remain reserved and are not retried", async t => {
  const w = await worker(t, { metaFailure: true });
  await w.comment();
  assert.equal(w.sends().length, 2);
  assert.ok(library.publicReplies.includes(w.sends()[1].body.message));
  await w.comment();
  assert.equal(w.sends().length, 2);
});

test("an unconfirmed private send never adds a DM confirmation", async t => {
  const w = await worker(t, { missingReceipt: true });
  await w.comment();
  assert.equal(w.sends().length, 2);
  assert.ok(library.publicReplies.includes(w.sends()[1].body.message));
  const reports = w.calls.filter(c => c.url.pathname === "/api/chat.postMessage");
  assert.ok(reports.every(c => c.body.text.includes("private message ID")));
});

test("a previously recorded DM can be confirmed without sending it again", async t => {
  const w = await worker(t);
  const { PROMORE_COMMENT_LEDGER: ledger } = await w.mf.getBindings();
  const object = ledger.get(ledger.idFromName("promore-comment-actions-test-v2"));
  await object.reserve("100", "private");
  await object.mark("100", "private", "sent");

  await w.comment();
  assert.equal(w.sends().length, 1);
  assert.equal(w.sends()[0].url.pathname, "/v25.0/100/replies");
  assert.match(w.sends()[0].body.message, dmConfirmation);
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

test("missing credentials and Slack failures preserve isolation", async t => {
  const missing = await worker(t, { bindings: { META_APP_SECRET: "" } });
  assert.equal((await missing.post("{}")).status, 503);
  assert.equal((await missing.health()).webhook.events.missing_secret.count, 1);
  const noMeta = await worker(t, { bindings: { META_IG_ACCESS_TOKEN: "" } });
  assert.equal((await noMeta.comment()).status, 200);
  assert.equal(noMeta.sends().length, 0);
  const slack = await worker(t, { slackFailure: "vertical-tech-ai-auto" });
  await slack.comment();
  assert.equal(slack.sends().length, 2);
  assert.deepEqual(slack.calls.filter(c => c.url.pathname === "/api/chat.postMessage").map(c => c.body.channel), ["vertical-tech-ai-auto"]);
  const allDown = await worker(t, { slackFailure: "all" });
  assert.equal((await allDown.comment()).status, 200);
  assert.equal(allDown.sends().length, 2);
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
    if (name === "public-only") assert.ok(library.publicReplies.includes(w.sends()[0].body.message));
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
  assert.equal(reports.filter(c => c.body.text.includes("Open post · DIRECT_123")).length, 1);
  assert.equal(reports.filter(c => c.body.text.includes("Open post · LOOKUP_123")).length, 2);
  assert.equal(w.calls.filter(c => c.url.searchParams.get("fields") === "permalink").length, 2);
  assert.equal(w.calls.filter(c => c.url.host === "api.openai.com").length, 0);
  assert.equal(w.sends().length, 4);
});

test("Meta authentication failure preserves comment and post links in both Slack reports", async t => {
  const w = await worker(t, { metaAuthFailure: true });
  await w.comment("301", "Link", {
    media: { id: "400", permalink: "https://www.instagram.com/reel/DIRECT_123/" },
    permalink: "https://www.instagram.com/reel/DIRECT_123/c/301/"
  });
  await w.comment("302", "Link", { media: { id: "401" } });
  const reports = w.calls.filter(c => c.url.pathname === "/api/chat.postMessage");
  assert.equal(reports.filter(c => c.body.text.includes("|Open comment>") &&
    c.body.text.includes("|Open post · DIRECT_123>") && c.body.text.includes("code=190") &&
    c.body.text.includes("Instagram eligibility")).length, 1);
  assert.equal(reports.filter(c => c.body.text.includes("Post link unavailable") &&
    c.body.text.includes("*Post lookup:* Meta HTTP 401")).length, 1);
  assert.equal(w.sends().length, 0);
});


test("a whole-word link request is answered once per channel across concurrent webhooks and restart", { timeout: 15_000 }, async t => {
  const persist = join(directory, "webhook-dedup-state");
  const privateStarted = Promise.withResolvers();
  const releasePrivate = Promise.withResolvers();
  const outcomes = [];
  const w = await worker(t, {
    persist,
    handleStructuredLogs: ({ message }) => {
      if (message.startsWith("{")) {
        const entry = JSON.parse(message);
        if (entry.event === "meta_action_outcome") outcomes.push(entry);
      }
    },
    beforeDm: async () => {
      privateStarted.resolve();
      await releasePrivate.promise;
    }
  });

  for (const [index, text] of ["Nice nails", "blinking", "hyperlink", "linktree"].entries()) {
    assert.equal((await w.comment(String(200 + index), text)).status, 200);
  }
  assert.equal(w.sends().length, 0, "unrelated and partial matches must not trigger either channel");

  const id = "99999999999999999";
  const first = w.comment(id, "Could I get the LiNk, please?");
  try {
    await Promise.race([privateStarted.promise, first.then(() => assert.fail("matching webhook completed without sending a DM"))]);
    const duplicates = await Promise.all(Array.from({ length: 5 }, () => w.comment(id, "Link")));
    assert.ok(duplicates.every(response => response.status === 200));
    assert.deepEqual(w.sends().map(call => call.url.pathname), ["/v25.0/123/messages"]);
  } finally {
    releasePrivate.resolve();
    await first;
  }
  assert.deepEqual(w.sends().map(call => call.url.pathname), [
    "/v25.0/123/messages", "/v25.0/" + id + "/replies"
  ]);
  assert.equal(w.sends()[0].body.recipient.comment_id, id);
  assert.match(w.sends()[1].body.message, dmConfirmation);

  await w.mf.dispose();
  assert.deepEqual(outcomes.map(({ commentId, action, status, responseId }) => ({ commentId, action, status, responseId })), [
    { commentId: id, action: "private", status: "sent", responseId: "sent-dm-fixture" },
    { commentId: id, action: "public", status: "sent", responseId: "sent-fixture" }
  ]);
  const restored = await worker(t, { persist, useStoredLibrary: true });
  assert.equal((await restored.comment(id)).status, 200);
  assert.equal(restored.sends().length, 0, "restarting the Worker must not reset send history");
  const { PROMORE_COMMENT_LEDGER: namespace } = await restored.mf.getBindings();
  const ledger = namespace.get(namespace.idFromName("promore-comment-actions-test-v2"));
  for (const action of ["private", "public"]) {
    const { reserved, previousStatus } = await ledger.reserve(id, action);
    assert.equal(reserved, false);
    assert.equal(previousStatus, "sent");
  }
});


test("70 customers with repeated Link comments on one post receive at most one response pair each", { timeout: 30_000 }, async t => {
  const persist = join(directory, "customer-post-dedup-state");
  const options = {
    persist,
    bindings: { SLACK_BOT_TOKEN: "" },
    authorForComment: id => id.startsWith("5") ? undefined : "9" + id.slice(-3)
  };
  const w = await worker(t, options);
  const customers = Array.from({ length: 70 }, (_, index) => String(index + 100));
  // Distinct comments by the same person arrive at the same time, along with a retry.
  for (let offset = 0; offset < customers.length; offset += 10) {
    const batch = customers.slice(offset, offset + 10);
    const responses = await Promise.all(batch.flatMap(customer => [
      w.comment("1" + customer), w.comment("2" + customer), w.comment("1" + customer)
    ]));
    assert.ok(responses.every(response => response.status === 200));
  }
  const dmComments = w.sends().filter(call => call.url.pathname.endsWith("/messages"))
    .map(call => call.body.recipient.comment_id).sort();
  const publicComments = w.sends().filter(call => call.url.pathname.endsWith("/replies"))
    .map(call => call.url.pathname.split("/")[2]).sort();
  assert.equal(dmComments.length, 70);
  assert.deepEqual(publicComments, dmComments, "Only the winning comment gets either send");
  assert.deepEqual(dmComments.map(id => id.slice(-3)).sort(), customers);

  await w.mf.dispose();
  const restored = await worker(t, { ...options, useStoredLibrary: true });
  await restored.comment("3100");
  await restored.comment("5100"); // Meta did not supply an author ID.
  await restored.comment("4101", "Link", { media: null });
  assert.equal(restored.sends().length, 0, "Restart and missing identities must not bypass the guard");
  await restored.comment("4100", "Link", { media: { id: "401" } });
  assert.equal(restored.sends().length, 2, "The same person can request a link on another post");
});


test("Promore comments are ignored using either webhook identity or Meta lookup", async t => {
  const direct = await worker(t);
  for (const [id, from] of [
    ["601", { id: "456", username: "@PrOmOrE.CoSmEtIcS" }],
    ["602", { id: "123" }]
  ]) {
    assert.equal((await direct.comment(id, "Please send the link", { from })).status, 200);
  }
  assert.equal(direct.calls.length, 0, "Recognized self-comments need no outbound requests");

  const lookup = await worker(t, { eligibility: { from: { id: "456", username: "PROMORE.COSMETICS" } } });
  await lookup.comment("603", "Link", { from: { id: "456", username: "stale.handle" } });
  assert.equal(lookup.calls.length, 1);
  assert.equal(lookup.calls[0].method, "GET", "Meta lookup must be the only outbound request");
  assert.equal(lookup.calls[0].url.pathname, "/v25.0/603");

  // Similar names and mentions of the brand in the text are still customer comments.
  await direct.comment("604", "@promore.cosmetics please send the link", {
    from: { id: "456", username: "promore.cosmetics.fan" }
  });
  assert.equal(direct.sends().length, 2);
});
