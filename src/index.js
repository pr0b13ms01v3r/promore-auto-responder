export { PromoreCommentLedger } from "./promore-comment-ledger.js";
import { log, LOG_VERSION } from "./logging.js";
import { selectReplies, selectDemoReplies, validateLibrary, HAS_URL, DM_PROMISE } from "./reply-library.js";
import config from "../config/automation.json";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
function safeCompare(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}
async function readLimitedBody(request, limit) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

async function verifySignature(payload, signature, secret) {
  if (!signature?.startsWith("sha256=") || !secret) return false;
  const hex = signature.slice(7);
  if (!/^[a-f0-9]{64}$/i.test(hex)) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return safeCompare(digest, new Uint8Array(hex.match(/.{2}/g).map(x => parseInt(x, 16))));
}
// @mentions and web addresses are not requests: "@demo_store" and "demo.com" must not trigger.
// Hashtags are kept as words, so "#demo" counts as the word demo.
function stripTagsAndUrls(text) {
  return text.normalize("NFKC")
    .replace(/(?:https?:\/\/|www\.)\S+/gi, " ")
    .replace(/\S+\.(?:com|in|co|net|org|io|shop|store|app|me)\b\S*/gi, " ")
    .replace(/@[\p{L}\p{N}._]+/gu, " ")
    .replace(/#/g, " ");
}
function matchesTrigger(text, trigger) {
  if (trigger.mode !== "keyword") return false;
  if (trigger.ignoreTagsAndUrls) text = stripTagsAndUrls(text);
  const source = trigger.caseSensitive ? text : text.toLowerCase();
  return trigger.keywords.some(keyword => {
    const word = trigger.caseSensitive ? keyword : keyword.toLowerCase();
    if (trigger.match === "exact") return source.trim() === word;
    if (trigger.match === "substring") return source.includes(word);
    let at = source.indexOf(word);
    while (at !== -1) {
      const before = at === 0 ? "" : source[at - 1];
      const after = source[at + word.length] ?? "";
      if ((!before || !/[a-z0-9]/i.test(before)) && (!after || !/[a-z0-9]/i.test(after))) return true;
      at = source.indexOf(word, at + 1);
    }
    return false;
  });
}
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function instagramId(value) {
  if (typeof value !== "string" && !Number.isSafeInteger(value)) return null;
  const id = String(value);
  return /^[1-9]\d{0,63}$/.test(id) ? id : null;
}
function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().replace(/^@/, "").toLowerCase() : "";
}
const ignoredCommenters = new Set((config.ignoredCommenterUsernames ?? []).map(normalizeUsername).filter(Boolean));

function ignoreCommenter(env, authorId, username) {
  return (authorId && authorId === instagramId(env.META_IG_USER_ID)) ||
    ignoredCommenters.has(normalizeUsername(username));
}

function commentEvents(payload) {
  if (!isObject(payload) || (payload.entry != null && !Array.isArray(payload.entry))) return null;
  const events = [];
  for (const entry of payload.entry ?? []) {
    if (!isObject(entry) || (entry.changes != null && !Array.isArray(entry.changes))) return null;
    for (const change of entry.changes ?? []) {
      if (!isObject(change)) return null;
      if (change.field !== "comments" && change.field !== "live_comments") continue;
      const value = change.value ?? {};
      const id = instagramId(value.id);
      if (typeof value.text !== "string" || !id) continue;
      events.push({ id, authorId: instagramId(value.from?.id), text: value.text, mediaId: instagramId(value.media?.id), permalink: value.media?.permalink ?? null, commentPermalink: value.comment_permalink ?? value.permalink ?? null, username: value.from?.username ?? null, accountId: String(entry.id ?? ""), field: change.field });
    }
  }
  return events;
}
function selectLink(text) {
  const lower = text.toLowerCase();
  const matching = config.links.catalog.find(item => item.keywords.some(k => lower.includes(k.toLowerCase())));
  return matching ?? config.links.catalog.find(item => item.id === config.links.defaultId);
}
function escapeSlack(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 1500);
}
function postShortcode(permalink) {
  if (typeof permalink !== "string") return null;
  const match = permalink.match(/^https:\/\/(?:www\.)?instagram\.com\/(?:p|reel|tv)\/([A-Za-z0-9_-]+)(?:[/?#]|$)/);
  return match?.[1] ?? null;
}
async function enrichPostShortcode(env, comment) {
  comment.postShortcode = postShortcode(comment.permalink);
  if (comment.postShortcode || !comment.mediaId || !env.META_IG_ACCESS_TOKEN) return;
  try {
    const media = await metaCall(env, "/" + encodeURIComponent(String(comment.mediaId)) + "?fields=permalink");
    comment.postShortcode = postShortcode(media.permalink);
    if (comment.postShortcode) comment.permalink = media.permalink;
  } catch (error) {
    comment.locationError = String(error.message).slice(0, 150);
    log("post_shortcode_lookup_failed", { commentId: comment.id, error: comment.locationError }, "warn");
  }
}
function instagramUrl(value) {
  if (typeof value !== "string" || value.length > 1000 || /[<>|\s]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && ["www.instagram.com", "instagram.com"].includes(url.host) &&
        !url.username && !url.password && postShortcode(url.href)) return url.href;
  } catch { /* Missing or malformed permalink. */ }
  return null;
}

function slackLocation(comment) {
  const direct = instagramUrl(comment.commentPermalink);
  const candidate = direct ? new URL(direct) : null;
  const commentUrl = candidate && (
    candidate.pathname.match(/\/c\/(\d+)(?:\/|$)/)?.[1] === comment.id ||
    candidate.searchParams.get("comment_id") === comment.id
  ) ? candidate : null;
  const postPath = commentUrl?.pathname.match(/^\/(?:p|reel|tv)\/[A-Za-z0-9_-]+/)?.[0];
  const post = instagramUrl(comment.permalink) ??
    (postPath ? new URL(postPath + "/", commentUrl).href : null);
  return [
    commentUrl ? "<" + escapeSlack(commentUrl.href) + "|Open comment>" : "Direct comment link unavailable",
    post ? "<" + escapeSlack(post) + "|Open post · " + postShortcode(post) + ">" : "Post link unavailable"
  ].join(" · ");
}

async function slackCall(token, method, body) {
  const response = await fetch("https://slack.com/api/" + method, {
    method: "POST",
    redirect: "manual",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(method + " failed: " + (result.error ?? response.status));
  return result;
}

async function notifySafely(env, comment, report) {
  if (!config.notifications?.slack?.enabled) return;
  if (!env.SLACK_BOT_TOKEN) {
    log("slack_notification_unavailable", { commentId: comment.id, reason: "missing_bot_token" }, "warn");
    return;
  }
  const { skipped, replies, delivery, error, stage } = report;
  const text = [
    "*💄 Promore | Instagram comment report*",
    "💬 *Comment:* " + escapeSlack(comment.text),
    "📍 *Instagram:* " + slackLocation(comment),
    ...(comment.username ? ["*Commenter:* @" + escapeSlack(comment.username)] : []),
    ...(comment.timestamp ? ["*Comment time:* " + escapeSlack(comment.timestamp)] : []),
    "*Keyword:* " + (skipped ? "No match" : report.flow === "demo" ? "Matched (Demo)" : "Matched"),
    ...["public", "private"].map(action => {
      const outcome = delivery?.[action];
      const detail = outcome?.error ?? outcome?.reason;
      return (action === "public" ? "*Public reply:* " : "*Private DM:* ") +
        escapeSlack(outcome?.status ?? "not_attempted") + (detail ? " · " + escapeSlack(detail) : "");
    }),
    ...(replies ? ["*Public draft:* " + escapeSlack(report.publicText ?? replies.publicReply), "*DM draft:* " + escapeSlack(replies.privateReply)] : []),
    ...(error ? ["*Failed stage:* " + escapeSlack(stage), "*Error:* " + escapeSlack(error)] : []),
    ...(comment.locationError ? ["*Post lookup:* " + escapeSlack(comment.locationError)] : [])
  ].join("\n");

  const channel = config.notifications.slack.channel;
  if (!channel) {
    log("slack_notification_unavailable", { commentId: comment.id, reason: "missing_channel" }, "warn");
    return;
  }
  try {
    await slackCall(env.SLACK_BOT_TOKEN, "chat.postMessage", {
      channel, text, unfurl_links: false, unfurl_media: false
    });
    log("slack_notification_sent", { commentId: comment.id, recipient: "channel" });
  } catch (failure) {
    log("slack_notification_failed", { commentId: comment.id, recipient: "channel", error: String(failure.message).slice(0, 150) }, "error");
  }
}

// Reserve only immediately before an actual Meta send, never during dry-run.
// This fails closed if the Durable Object is missing or unavailable.
async function reserveBeforeMetaSend(env, commentId, action) {
  const ledger = commentLedger(env);
  const result = await ledger.reserve(String(commentId), action);
  if (result.reserved) log("meta_action_reserved", { commentId, action });
  else log("duplicate_skipped", { commentId, action, previousStatus: result.previousStatus });
  return result;
}
async function markMetaOutcome(env, commentId, action, status, responseId) {
  const ledger = commentLedger(env);
  await ledger.mark(String(commentId), action, status);
  log("meta_action_outcome", { commentId, action, status, ...(responseId ? { responseId } : {}) });
}

const META_BASE = "https://graph.instagram.com/v25.0";
function liveReady(env) {
  return config.delivery.mode === "live" && Boolean(env.META_IG_ACCESS_TOKEN && env.META_IG_USER_ID && env.META_IG_WEBHOOK_ACCOUNT_ID && env.PROMORE_COMMENT_LEDGER);
}
async function metaCall(env, path, body = null) {
  const response = await fetch(META_BASE + path, {
    method: body ? "POST" : "GET",
    redirect: "manual",
    headers: { Authorization: "Bearer " + env.META_IG_ACCESS_TOKEN, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.error) {
    const error = data.error || {};
    throw new Error("Meta HTTP " + response.status + ", code=" + String(error.code ?? "unknown").slice(0, 30) +
      ", subcode=" + String(error.error_subcode ?? "none").slice(0, 30) +
      ", type=" + String(error.type ?? "unknown").slice(0, 60));
  }
  return data;
}
async function verifyCommentEligibility(env, comment) {
  if (!/^\d{1,64}$/.test(comment.id) || !/^\d{1,64}$/.test(String(env.META_IG_USER_ID))) throw new Error("Invalid Instagram identifiers");
  if (!/^\d{1,64}$/.test(String(env.META_IG_WEBHOOK_ACCOUNT_ID ?? ""))) throw new Error("META_IG_WEBHOOK_ACCOUNT_ID is missing or invalid");
  if (comment.accountId !== String(env.META_IG_WEBHOOK_ACCOUNT_ID)) {
    log("instagram_account_id_mismatch", { webhookEntryId: comment.accountId, configuredWebhookAccountId: String(env.META_IG_WEBHOOK_ACCOUNT_ID), configuredInstagramUserId: String(env.META_IG_USER_ID), commentId: comment.id }, "warn");
    throw new Error("Webhook account does not match configured Instagram webhook account");
  }
  if (comment.field !== "comments") throw new Error("Live comments require separate broadcast eligibility; skipped");
  const data = await metaCall(env, "/" + encodeURIComponent(comment.id) + "?fields=id,timestamp,from");
  comment.username ??= data.from?.username ?? null;
  comment.timestamp = data.timestamp;
  if (instagramId(data.id) !== comment.id) throw new Error("Comment lookup returned an unexpected ID");
  const authorId = instagramId(data.from?.id) ?? comment.authorId;
  if (ignoreCommenter(env, authorId, data.from?.username)) return null;
  if (!data.timestamp) throw new Error("Comment timestamp unavailable; cannot verify private reply window");
  const age = Date.now() - Date.parse(data.timestamp);
  if (!Number.isFinite(age) || age < -300000 || age >= 7 * 86400000) throw new Error("Comment outside private reply window");
  if (!authorId || !comment.mediaId) throw new Error("Missing Instagram author or post ID. Cannot safely deduplicate this response");
  return authorId;
}
async function sendMetaAction(env, comment, action, text) {
  const { reserved, previousStatus } = await reserveBeforeMetaSend(env, comment.id, action);
  if (!reserved) return { status: "duplicate", previousStatus };
  try {
    const receipt = await (action === "public"
      ? metaCall(env, "/" + encodeURIComponent(comment.id) + "/replies", { message: text })
      : metaCall(env, "/" + encodeURIComponent(String(env.META_IG_USER_ID)) + "/messages", { recipient: { comment_id: comment.id }, message: { text } }));
    const responseId = action === "public" ? receipt?.id : receipt?.message_id;
    if (typeof responseId !== "string" || !responseId.trim()) {
      throw new Error(action === "public" ? "Meta response did not confirm the public reply ID" : "Meta response did not confirm the private message ID");
    }
    await markMetaOutcome(env, comment.id, action, "sent", responseId.slice(0, 256));
    return { status: "sent" };
  } catch (error) {
    await markMetaOutcome(env, comment.id, action, "failed_uncertain");
    return { status: "failed_uncertain", error: String(error.message).slice(0, 250) };
  }
}
async function deliverReplies(env, comment, report) {
  const delivery = report.delivery = { public: { status: "not_attempted" }, private: { status: "not_attempted" } };
  report.stage = "Instagram eligibility";
  if (!liveReady(env)) {
    for (const action of ["public", "private"]) {
      delivery[action] = { status: "not_sent", reason: "live_credentials_or_ledger_missing" };
    }
    throw new Error("Instagram delivery credentials or ledger missing");
  }
  const authorId = await verifyCommentEligibility(env, comment);
  if (authorId === null) {
    report.ignoredCommenter = true;
    return;
  }
  const { allowPublicReplies, allowPrivateReplies } = config.delivery;
  if (allowPublicReplies || allowPrivateReplies) {
    report.stage = "customer and post deduplication";
    // "Demo" requests are tracked separately so a Link comment never blocks a Demo reply on the same post.
    const owner = await commentLedger(env).claimPostResponse(comment.mediaId, authorId, comment.id, report.flow);
    if (owner !== comment.id) {
      const blocked = { status: "duplicate", reason: "Another comment from this customer on this post already owns the response" };
      delivery.public = allowPublicReplies ? blocked : { status: "disabled" };
      delivery.private = allowPrivateReplies ? blocked : { status: "disabled" };
      log("repeat_customer_comment_skipped", { commentId: comment.id, originalCommentId: owner });
      return;
    }
  }
  report.stage = "private delivery";
  delivery.private = allowPrivateReplies
    ? await sendMetaAction(env, comment, "private", report.replies.privateReply)
    : { status: "disabled" };

  report.stage = "public delivery";
  delivery.public = { status: "disabled" };
  if (allowPublicReplies) {
    // Another webhook owns the in-flight DM and will handle the public reply.
    if (delivery.private.status === "duplicate" && delivery.private.previousStatus === "reserved") {
      delivery.public = { status: "not_attempted", reason: "private_send_in_progress_or_unresolved" };
      return;
    }
    const dmConfirmed = delivery.private.status === "sent" || delivery.private.previousStatus === "sent";
    const { publicReply, dmConfirmation } = report.replies;
    // Preserve the finished public template and separate the confirmation from its final sentence.
    const separator = /[.!?](?:\s*\p{Extended_Pictographic}\p{Variation_Selector}?)?$/u.test(publicReply) ? " " : ". ";
    report.publicText = dmConfirmed ? publicReply + separator + dmConfirmation : publicReply;
    delivery.public = await sendMetaAction(env, comment, "public", report.publicText);
  }
}

async function processComments(comments, env) {
  if (!config.enabled) return;
  for (const comment of comments) {
    if (ignoreCommenter(env, comment.authorId, comment.username)) {
      log("comment_skipped", { commentId: comment.id, reason: "ignored_commenter", source: "webhook" });
      continue;
    }
    const isDemo = Boolean(config.demo) && matchesTrigger(comment.text, config.demo.trigger);
    const report = { skipped: !isDemo && !matchesTrigger(comment.text, config.trigger), stage: "post lookup", flow: isDemo ? "demo" : "link" };
    try {
      await enrichPostShortcode(env, comment);
      if (report.skipped) {
        log("comment_skipped", { commentId: comment.id, postShortcode: comment.postShortcode ?? null, reason: "no_link_request" });
      } else {
        report.stage = "reply library selection";
        let link, replies;
        if (isDemo) {
          link = new URL(config.demo.url);
        } else {
          const library = await commentLedger(env).getReplyLibrary();
          if (!library) throw new Error("No active reply library");
          link = new URL(selectLink(comment.text)?.url);
        }
        if (link.protocol !== "https:" || link.username || link.password) throw new Error("Invalid approved link");
        replies = isDemo
          ? await selectDemoReplies(config.demo, comment.id, link.href)
          : await selectReplies(await commentLedger(env).getReplyLibrary(), comment.id, link.href);
        if (HAS_URL.test(replies.publicReply) || DM_PROMISE.test(replies.publicReply) || replies.privateReply.length > 1000) {
          throw new Error("Selected reply failed delivery validation");
        }
        report.replies = replies;
        if (config.delivery.mode === "live") await deliverReplies(env, comment, report);
        if (report.ignoredCommenter) {
          log("comment_skipped", { commentId: comment.id, reason: "ignored_commenter", source: "meta_lookup" });
          continue;
        }
        log("comment_decision_processed", {
          mode: config.delivery.mode, commentId: comment.id, postShortcode: comment.postShortcode ?? null,
          libraryVersion: replies.version, publicDelivery: report.delivery?.public.status ?? "not_attempted",
          privateDelivery: report.delivery?.private.status ?? "not_attempted"
        });
      }
    } catch (error) {
      report.error = String(error.message).slice(0, 400);
      log("decision_failed", { commentId: comment.id, stage: report.stage, message: report.error }, "error");
    }
    await notifySafely(env, comment, report);
  }
}

function commentLedger(env) {
  if (!env.PROMORE_COMMENT_LEDGER) throw new Error("Promore ledger binding unavailable");
  return env.PROMORE_COMMENT_LEDGER.get(env.PROMORE_COMMENT_LEDGER.idFromName("promore-comment-actions-test-v2"));
}
async function recordWebhookDiagnostic(env, stage, comments = 0) {
  try {
    if (env.PROMORE_COMMENT_LEDGER) await commentLedger(env).recordWebhook(stage, comments);
    else log("webhook_diagnostics_unavailable", { reason: "missing_binding" }, "error");
  } catch (error) {
    log("webhook_diagnostics_failed", { stage, error: String(error.message).slice(0, 120) }, "error");
  }
}
async function getHealth(env) {
  let webhook = { status: "unavailable" };
  try {
    if (env.PROMORE_COMMENT_LEDGER) {
      webhook = { status: "available", ...await commentLedger(env).webhookStatus() };
    }
  } catch (error) {
    webhook = { status: "unavailable", reason: "diagnostics_read_failed" };
  }
  let replyLibrary = { status: "unavailable" };
  try {
    replyLibrary = await commentLedger(env).replyLibraryStatus();
  } catch {
    log("reply_library_status_failed", {}, "warn");
  }
  return {
    ok: true,
    service: "promore-auto-responder",
    logVersion: LOG_VERSION,
    time: new Date().toISOString(),
    webhook,
    replyLibrary,
    configuration: {
      metaSignatureSecretConfigured: Boolean(env.META_APP_SECRET),
      metaVerificationTokenConfigured: Boolean(env.META_VERIFY_TOKEN),
      slackConfigured: Boolean(env.SLACK_BOT_TOKEN && config.notifications?.slack?.channel),
      durableObjectConfigured: Boolean(env.PROMORE_COMMENT_LEDGER)
    },
    deliveryMode: config.delivery.mode,
    sendingEnabled: liveReady(env) && replyLibrary.status === "ready",
    metaSendingCredentialsConfigured: Boolean(env.META_IG_ACCESS_TOKEN && env.META_IG_USER_ID),
    webhookAccountIdConfigured: Boolean(env.META_IG_WEBHOOK_ACCOUNT_ID),
    trigger: config.trigger,
    demoTrigger: config.demo?.trigger ?? null
  };
}

async function maintainLibrary(request, env, rollback) {
  const auth = request.headers.get("Authorization") ?? "";
  if (!env.REPLY_LIBRARY_ADMIN_TOKEN ||
      !safeCompare(encoder.encode(auth), encoder.encode("Bearer " + env.REPLY_LIBRARY_ADMIN_TOKEN))) {
    return new Response("Forbidden", { status: 403 });
  }
  if (request.method !== (rollback ? "POST" : "PUT")) return new Response("Method Not Allowed", { status: 405 });
  let input;
  if (!rollback) {
    if (!request.body) return new Response("Missing library", { status: 400 });
    const body = await readLimitedBody(request, 600_000);
    if (body === null) return new Response("Library too large", { status: 413 });
    try { input = validateLibrary(JSON.parse(decoder.decode(body))); }
    catch (error) { return Response.json({ error: error.message }, { status: 400 }); }
  }
  const ledger = commentLedger(env);
  const published = rollback ? await ledger.rollbackReplyLibrary() : await ledger.publishReplyLibrary(input);
  return published ? Response.json(published) : new Response("No previous library", { status: 409 });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json(await getHealth(env), { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/admin/reply-library" || url.pathname === "/admin/reply-library/rollback") {
      return maintainLibrary(request, env, url.pathname.endsWith("/rollback"));
    }
    if (url.pathname !== "/webhook") return new Response("Not Found", { status: 404 });
    if (request.method === "GET") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");
      if (mode !== "subscribe" || !env.META_VERIFY_TOKEN || !token || !challenge) return new Response("Forbidden", { status: 403 });
      if (!safeCompare(encoder.encode(token), encoder.encode(env.META_VERIFY_TOKEN))) return new Response("Forbidden", { status: 403 });
      return new Response(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
    }
    if (request.method === "POST") {
      ctx.waitUntil(recordWebhookDiagnostic(env, "received"));
      if (!env.META_APP_SECRET) { ctx.waitUntil(recordWebhookDiagnostic(env, "missing_secret")); return new Response("Webhook not configured", { status: 503 }); }
      const buffer = await readLimitedBody(request, 1024 * 1024);
      if (buffer === null) { ctx.waitUntil(recordWebhookDiagnostic(env, "oversized")); return new Response("Payload too large", { status: 413 }); }
      if (!await verifySignature(buffer, request.headers.get("x-hub-signature-256"), env.META_APP_SECRET)) { ctx.waitUntil(recordWebhookDiagnostic(env, "rejected_signature")); return new Response("Unauthorized", { status: 401 }); }
      let event;
      try { event = JSON.parse(decoder.decode(buffer)); }
      catch { ctx.waitUntil(recordWebhookDiagnostic(env, "invalid_json")); return new Response("Invalid JSON", { status: 400 }); }
      const comments = commentEvents(event);
      if (comments === null) {
        ctx.waitUntil(recordWebhookDiagnostic(env, "invalid_payload"));
        return new Response("Invalid webhook payload", { status: 400 });
      }
      ctx.waitUntil(recordWebhookDiagnostic(env, "verified", comments.length));
      log("webhook_received", { entries: event.entry?.length ?? 0 });
      ctx.waitUntil(processComments(comments, env));
      return new Response("EVENT_RECEIVED", { status: 200 });
    }
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
};
