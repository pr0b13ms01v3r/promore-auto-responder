import { PromoreCommentLedger } from "./promore-comment-ledger.js";
export { PromoreCommentLedger };
import config from "../config/automation.json";

const LOG_VERSION = "202610270245";
const encoder = new TextEncoder();
function safeCompare(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  const left = new Uint8Array(a);
  const right = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}
async function verifySignature(payload, signature, secret) {
  if (!signature?.startsWith("sha256=") || !secret) return false;
  const hex = signature.slice(7);
  if (!/^[a-f0-9]{64}$/i.test(hex)) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return safeCompare(digest, new Uint8Array(hex.match(/.{2}/g).map(x => parseInt(x, 16))));
}
function matchesTrigger(text, trigger) {
  if (trigger.mode !== "keyword") return false;
  const source = trigger.caseSensitive ? text : text.toLowerCase();
  return trigger.keywords.some(keyword => {
    const word = trigger.caseSensitive ? keyword : keyword.toLowerCase();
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
function commentEvents(payload) {
  const events = [];
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== "comments" && change.field !== "live_comments") continue;
      const value = change.value ?? {};
      if (typeof value.text !== "string" || !value.id) continue;
      events.push({ id: String(value.id), text: value.text, mediaId: value.media?.id ?? null, permalink: value.media?.permalink ?? null, accountId: String(entry.id ?? ""), field: change.field });
    }
  }
  return events;
}
function selectLink(text) {
  const lower = text.toLowerCase();
  const matching = config.links.catalog.filter(item => item.keywords.some(k => lower.includes(k.toLowerCase())));
  return matching[0] ?? config.links.catalog.find(item => item.id === config.links.defaultId);
}
async function decide(comment, env) {
  if (!env.OPENAI_API_KEY) return { status: "skipped", reason: "OPENAI_API_KEY_not_configured" };
  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.OPENAI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: config.ai.model,
      instructions: config.ai.instructions + "\nReturn a JSON object with action (public|private|both|none), publicReply, privateReply, and reason. This is a draft only; no messages will be sent.",
      input: "Comment: " + comment.text + "\nApproved link: " + selectLink(comment.text).url + "\nNever use any other URL.",
      text: { format: { type: "json_schema", name: "reply_decision", strict: true, schema: { type: "object", additionalProperties: false, properties: { action: { type: "string", enum: ["public", "private", "both", "none"] }, publicReply: { type: "string" }, privateReply: { type: "string" }, reason: { type: "string" } }, required: ["action", "publicReply", "privateReply", "reason"] } } },
      store: false
    })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const code = String(body.error?.code ?? "unknown").slice(0, 80);
    const type = String(body.error?.type ?? "unknown").slice(0, 80);
    throw new Error("OpenAI request failed: HTTP " + response.status + ", code=" + code + ", type=" + type);
  }
  const result = await response.json();
  const output = result.output?.flatMap(item => item.content ?? []).find(part => part.type === "output_text")?.text;
  if (!output) throw new Error("OpenAI returned no structured output");
  return JSON.parse(output);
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
    console.warn(JSON.stringify({ version: LOG_VERSION, event: "post_shortcode_lookup_failed", commentId: comment.id, error: String(error.message).slice(0, 150) }));
  }
}
function postLocation(comment) {
  const shortcode = comment.postShortcode ?? postShortcode(comment.permalink);
  if (!shortcode) return "Instagram post (shortcode unavailable)";
  const permalink = "https://www.instagram.com/p/" + shortcode + "/";
  return "<" + permalink + "|Post shortcode: " + shortcode + ">";
}
async function sendSlackNotification(env, comment, status, decision = null, error = null, delivery = null) {
  if (!config.notifications?.slack?.enabled) return;
  if (!env.SLACK_BOT_TOKEN || !env.SLACK_USER_ID) {
    console.warn(JSON.stringify({ version: LOG_VERSION, event: "slack_notification_unavailable", commentId: comment.id, reason: "missing_credentials" }));
    return;
  }
  const attempted = delivery && [delivery.public?.status, delivery.private?.status].some(value => value === "sent" || value === "failed_uncertain" || value === "duplicate");
  const sent = delivery && [delivery.public?.status, delivery.private?.status].some(value => value === "sent");
  const failed = delivery && [delivery.public?.status, delivery.private?.status].some(value => value === "failed_uncertain");
  const state = status === "failed" || failed ? "❌ Delivery failed or uncertain" : status === "skipped" || decision?.status === "skipped" ? "⏭️ Skipped" : sent ? "✅ Instagram message sent" : attempted ? "⏭️ Already processed" : delivery ? "⏸️ No Instagram message sent" : "📝 Draft only";
  const lines = [
    "*💄 Promore | Instagram comment report*",
    "*Log version:* " + LOG_VERSION,
    "*Overall:* " + state,
    "📥 *Webhook:* ✅ Received and signature verified",
    "💬 *Comment:* \"" + escapeSlack(comment.text) + "\"",
    "📍 *Post:* " + postLocation(comment),
    "🔎 *Keyword check:* " + (status === "skipped" ? "⏭️ No matching link keyword" : "✅ Matched"),
    "🤖 *OpenAI (" + escapeSlack(config.ai.model) + "):* " + (status === "failed" ? "❌ Failed" : status === "skipped" ? "⏭️ Not called" : decision?.status === "skipped" ? "⏭️ " + escapeSlack(decision.reason) : "✅ Draft generated"),
    "🛡️ *Public link guard:* " + (decision?.publicLinkBlocked ? "⚠️ Link removed from public draft" : status === "failed" || status === "skipped" || decision?.status === "skipped" ? "⏭️ Not applicable" : "✅ Checked"),
    "📤 *Instagram public reply:* " + (delivery ? escapeSlack(delivery.public.status) : config.delivery.mode === "live" ? "⏭️ Not attempted" : "⏸️ Not sent (dry-run)"),
    "✉️ *Instagram private DM:* " + (delivery ? escapeSlack(delivery.private.status) : config.delivery.mode === "live" ? "⏭️ Not attempted" : "⏸️ Not sent (dry-run)"),
    "🧾 *Deduplication:* " + (attempted ? "✅ Checked before requested sends" : "⏭️ No Meta send attempted"),
    "⚙️ *Delivery mode:* " + escapeSlack(config.delivery.mode),
    "🔔 *Slack:* 📬 Sending this report"
  ];
  if (decision && !decision.status) {
    lines.push("🎯 *Suggested action:* " + escapeSlack(decision.action || "none"));
    lines.push("📝 *Public draft:* " + escapeSlack(decision.publicReply || "None"));
    lines.push("💌 *Private draft:* " + escapeSlack(decision.privateReply || "None"));
    if (decision.reason) lines.push("ℹ️ *Reason:* " + escapeSlack(decision.reason));
  }
  if (error) lines.push("🚨 *Error:* " + escapeSlack(error));
  if (delivery) for (const action of ["public", "private"]) if (delivery[action]?.error || delivery[action]?.reason) lines.push("🚨 *" + action + " detail:* " + escapeSlack(delivery[action].error || delivery[action].reason));
  const message = lines.join("\n");
  const open = await fetch("https://slack.com/api/conversations.open", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.SLACK_BOT_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ users: env.SLACK_USER_ID })
  });
  const opened = await open.json();
  if (!open.ok || !opened.ok || !opened.channel?.id) throw new Error("Slack DM open failed: " + (opened.error ?? open.status));
  const posted = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.SLACK_BOT_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ channel: opened.channel.id, text: message, unfurl_links: false, unfurl_media: false })
  });
  const result = await posted.json();
  if (!posted.ok || !result.ok) throw new Error("Slack message failed: " + (result.error ?? posted.status));
  console.log(JSON.stringify({ version: LOG_VERSION, event: "slack_notification_sent", commentId: comment.id, status }));
}
async function notifySafely(env, comment, status, decision = null, error = null, delivery = null) {
  try { await sendSlackNotification(env, comment, status, decision, error, delivery); }
  catch (failure) { console.error(JSON.stringify({ version: LOG_VERSION, event: "slack_notification_failed", commentId: comment.id, error: String(failure.message).slice(0, 150) })); }
}

// Reserve only immediately before a future actual Meta send, never during dry-run.
// This fails closed if the Durable Object is missing or unavailable.
async function reserveBeforeMetaSend(env, commentId, action) {
  if (!env.PROMORE_COMMENT_LEDGER) throw new Error("Promore ledger binding unavailable");
  const id = env.PROMORE_COMMENT_LEDGER.idFromName("promore-comment-actions-test-v2");
  const ledger = env.PROMORE_COMMENT_LEDGER.get(id);
  const result = await ledger.reserve(String(commentId), action);
  console.log(JSON.stringify({ version: LOG_VERSION, event: result.reserved ? "meta_action_reserved" : "duplicate_skipped", commentId: String(commentId), action }));
  return result.reserved;
}
async function markMetaOutcome(env, commentId, action, status) {
  if (!env.PROMORE_COMMENT_LEDGER) throw new Error("Promore ledger binding unavailable");
  const ledger = env.PROMORE_COMMENT_LEDGER.get(env.PROMORE_COMMENT_LEDGER.idFromName("promore-comment-actions-test-v2"));
  await ledger.mark(String(commentId), action, status);
  console.log(JSON.stringify({ version: LOG_VERSION, event: "meta_action_outcome", commentId: String(commentId), action, status }));
}


const META_API_VERSION = "v25.0";
const META_BASE = "https://graph.instagram.com/" + META_API_VERSION;
function liveReady(env) {
  return config.delivery.mode === "live" && Boolean(env.META_IG_ACCESS_TOKEN && env.META_IG_USER_ID && env.META_IG_WEBHOOK_ACCOUNT_ID && env.PROMORE_COMMENT_LEDGER);
}
function validMessage(text, allowLink = false) {
  return typeof text === "string" && text.trim().length > 0 && text.length <= 1000 &&
    (allowLink || !/https?:\/\/|www\./i.test(text));
}
async function metaCall(env, path, body = null) {
  const response = await fetch(META_BASE + path, {
    method: body ? "POST" : "GET",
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
    console.warn(JSON.stringify({ version: LOG_VERSION, event: "instagram_account_id_mismatch", webhookEntryId: comment.accountId, configuredWebhookAccountId: String(env.META_IG_WEBHOOK_ACCOUNT_ID), configuredInstagramUserId: String(env.META_IG_USER_ID), commentId: comment.id }));
    throw new Error("Webhook account does not match configured Instagram webhook account");
  }
  if (comment.field !== "comments") throw new Error("Live comments require separate broadcast eligibility; skipped");
  const data = await metaCall(env, "/" + encodeURIComponent(comment.id) + "?fields=id,timestamp,from");
  if (String(data.id) !== comment.id || !data.timestamp) throw new Error("Comment timestamp unavailable; cannot verify private reply window");
  if (data.from?.id && String(data.from.id) === String(env.META_IG_USER_ID)) throw new Error("Self-comment; skipped");
  const age = Date.now() - Date.parse(data.timestamp);
  if (!Number.isFinite(age) || age < -300000 || age >= 7 * 86400000) throw new Error("Comment outside private reply window");
}
async function sendMetaAction(env, comment, action, text) {
  const reserved = await reserveBeforeMetaSend(env, comment.id, action);
  if (!reserved) return { status: "duplicate" };
  try {
    const data = action === "public"
      ? await metaCall(env, "/" + encodeURIComponent(comment.id) + "/replies", { message: text })
      : await metaCall(env, "/" + encodeURIComponent(String(env.META_IG_USER_ID)) + "/messages", { recipient: { comment_id: comment.id }, message: { text } });
    await markMetaOutcome(env, comment.id, action, "sent");
    return { status: "sent", responseIdPresent: Boolean(data.id || data.message_id) };
  } catch (error) {
    await markMetaOutcome(env, comment.id, action, "failed_uncertain");
    return { status: "failed_uncertain", error: String(error.message).slice(0, 250) };
  }
}
async function deliverDecision(env, comment, decision) {
  const result = { public: { status: "not_requested" }, private: { status: "not_requested" } };
  if (!liveReady(env)) {
    console.error(JSON.stringify({ version: LOG_VERSION, event: "live_delivery_not_ready", metaTokenConfigured: Boolean(env.META_IG_ACCESS_TOKEN), metaUserIdConfigured: Boolean(env.META_IG_USER_ID), webhookAccountIdConfigured: Boolean(env.META_IG_WEBHOOK_ACCOUNT_ID), ledgerConfigured: Boolean(env.PROMORE_COMMENT_LEDGER) }));
    return { public: { status: "not_sent", reason: "live_credentials_or_ledger_missing" }, private: { status: "not_sent", reason: "live_credentials_or_ledger_missing" } };
  }
  if (!["public", "private", "both", "none"].includes(decision.action)) throw new Error("Invalid AI action");
  if (decision.action === "none") return result;
  await verifyCommentEligibility(env, comment);
  const link = selectLink(comment.text)?.url;
  const wantsPrivate = decision.action === "private" || decision.action === "both";
  const wantsPublic = decision.action === "public" || decision.action === "both";
  if (wantsPrivate && config.delivery.allowPrivateReplies) {
    // Never send an AI-invented URL. Private reply must include the exact approved link.
    const privateText = validMessage(decision.privateReply, true) && link && decision.privateReply.includes(link) &&
      !(/https?:\/\/[^\s<>]+/gi.test(decision.privateReply.replaceAll(link, "")))
      ? decision.privateReply : "Here's the link you asked for: " + link;
    result.private = await sendMetaAction(env, comment, "private", privateText);
  }
  if (wantsPublic && config.delivery.allowPublicReplies) {
    const publicText = validMessage(decision.publicReply) ? decision.publicReply : "Thanks for your comment! 💖";
    // Do not imply DM delivery unless private action actually succeeded.
    const safeText = result.private.status === "sent" ? publicText :
      /(?:sent|check your dm|in your dm|inbox|messaged you)/i.test(publicText) ? "Thanks for your comment! 💖" : publicText;
    result.public = await sendMetaAction(env, comment, "public", safeText);
  }
  return result;
}

async function processEvent(payload, env) {
  const comments = commentEvents(payload);
  for (const comment of comments) {
    if (!config.enabled) continue;
    if (!matchesTrigger(comment.text, config.trigger)) {
      await enrichPostShortcode(env, comment);
      await notifySafely(env, comment, "skipped");
      console.log(JSON.stringify({ version: LOG_VERSION, event: "comment_skipped", commentId: comment.id, postShortcode: comment.postShortcode ?? null, reason: "no_link_request" }));
      continue;
    }
    try {
      await enrichPostShortcode(env, comment);
      const decision = await decide(comment, env);
      // One OpenAI response decides both channels. Sanitize public text without
      // changing the jointly selected action or discarding the private draft.
      if (decision.publicReply && /https?:\/\/|www\./i.test(decision.publicReply)) {
        decision.publicReply = "";
        decision.publicLinkBlocked = true;
      }
      console.log(JSON.stringify({ version: LOG_VERSION, event: "joint_reply_decision", commentId: comment.id, postShortcode: comment.postShortcode ?? null, action: decision.action ?? null, publicDraftPresent: Boolean(decision.publicReply), privateDraftPresent: Boolean(decision.privateReply) }));
      const delivery = config.delivery.mode === "live" ? await deliverDecision(env, comment, decision) : null;
      await notifySafely(env, comment, "drafted", decision, null, delivery);
      // Do not log personal data or the AI-generated message body.
      console.log(JSON.stringify({ version: LOG_VERSION, event: "comment_decision_processed", mode: config.delivery.mode, commentId: comment.id, postShortcode: comment.postShortcode ?? null, status: decision.status ?? "drafted", action: decision.action ?? null, reason: decision.reason ?? null, publicDelivery: delivery?.public?.status ?? "not_attempted", privateDelivery: delivery?.private?.status ?? "not_attempted" }));
    } catch (error) {
      await notifySafely(env, comment, "failed", null, String(error.message).slice(0, 400));
      console.error(JSON.stringify({ version: LOG_VERSION, event: "decision_failed", commentId: comment.id, message: String(error.message).slice(0, 150) }));
    }
  }
}

function diagnosticLedger(env) {
  if (!env.PROMORE_COMMENT_LEDGER) return null;
  return env.PROMORE_COMMENT_LEDGER.get(env.PROMORE_COMMENT_LEDGER.idFromName("promore-comment-actions-test-v2"));
}
async function recordWebhookDiagnostic(env, stage, comments = 0) {
  try {
    const ledger = diagnosticLedger(env);
    if (ledger) await ledger.recordWebhook(stage, comments);
    else console.error(JSON.stringify({ version: LOG_VERSION, event: "webhook_diagnostics_unavailable", reason: "missing_binding" }));
  } catch (error) {
    console.error(JSON.stringify({ version: LOG_VERSION, event: "webhook_diagnostics_failed", stage, error: String(error.message).slice(0, 120) }));
  }
}
async function getHealth(env) {
  let webhook = { status: "unavailable" };
  try {
    const ledger = diagnosticLedger(env);
    webhook = ledger ? { status: "available", ...await ledger.webhookStatus() } : webhook;
  } catch (error) {
    webhook = { status: "unavailable", reason: "diagnostics_read_failed" };
  }
  return {
    ok: true,
    service: "promore-auto-responder",
    logVersion: LOG_VERSION,
    time: new Date().toISOString(),
    webhook,
    configuration: {
      metaSignatureSecretConfigured: Boolean(env.META_APP_SECRET),
      metaVerificationTokenConfigured: Boolean(env.META_VERIFY_TOKEN),
      openaiConfigured: Boolean(env.OPENAI_API_KEY),
      slackConfigured: Boolean(env.SLACK_BOT_TOKEN && env.SLACK_USER_ID),
      durableObjectConfigured: Boolean(env.PROMORE_COMMENT_LEDGER)
    },
    deliveryMode: config.delivery.mode,
    sendingEnabled: liveReady(env),
    metaSendingCredentialsConfigured: Boolean(env.META_IG_ACCESS_TOKEN && env.META_IG_USER_ID),
    webhookAccountIdConfigured: Boolean(env.META_IG_WEBHOOK_ACCOUNT_ID),
    trigger: config.trigger
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json(await getHealth(env), { headers: { "Cache-Control": "no-store" } });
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
      const buffer = await request.arrayBuffer();
      if (buffer.byteLength > 1024 * 1024) { ctx.waitUntil(recordWebhookDiagnostic(env, "oversized")); return new Response("Payload too large", { status: 413 }); }
      if (!await verifySignature(buffer, request.headers.get("x-hub-signature-256"), env.META_APP_SECRET)) { ctx.waitUntil(recordWebhookDiagnostic(env, "rejected_signature")); return new Response("Unauthorized", { status: 401 }); }
      let event;
      try { event = JSON.parse(new TextDecoder().decode(buffer)); }
      catch { ctx.waitUntil(recordWebhookDiagnostic(env, "invalid_json")); return new Response("Invalid JSON", { status: 400 }); }
      ctx.waitUntil(recordWebhookDiagnostic(env, "verified", commentEvents(event).length));
      console.log(JSON.stringify({ version: LOG_VERSION, event: "webhook_received", object: event.object, entries: event.entry?.length ?? 0 }));
      ctx.waitUntil(processEvent(event, env));
      return new Response("EVENT_RECEIVED", { status: 200 });
    }
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }
};
