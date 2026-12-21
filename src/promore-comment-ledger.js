import { DurableObject } from "cloudflare:workers";
import { log } from "./logging.js";
import { validateLibrary } from "./reply-library.js";
import starter from "../config/reply-library.seed.json";

// Durable Object is the authoritative, persistent deduplication ledger.
// Reservations are intentionally never auto-expired: ambiguous Meta outcomes
// must be reviewed rather than risk a second customer-facing send.
export class PromoreCommentLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reservations (comment_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (comment_id, action))"
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS post_responses (media_id TEXT NOT NULL, author_id TEXT NOT NULL, comment_id TEXT NOT NULL, PRIMARY KEY (media_id, author_id))"
    );
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS webhook_status (stage TEXT PRIMARY KEY, count INTEGER NOT NULL, last_seen TEXT NOT NULL, comment_events INTEGER NOT NULL DEFAULT 0)");
  }

  async loadReplyLibraries() {
    const existing = await this.ctx.storage.get("reply-libraries");
    if (existing) return existing;

    // Seed empty storage on the first read. A concurrent publishing request
    // can win the transaction without having its new library overwritten.
    return this.ctx.storage.transaction(async txn => {
      const current = await txn.get("reply-libraries");
      if (current) return current;
      const active = {
        ...validateLibrary(starter), version: crypto.randomUUID(), createdAt: new Date().toISOString()
      };
      const libraries = { active, previous: null };
      await txn.put("reply-libraries", libraries);
      return libraries;
    });
  }

  async getReplyLibrary() {
    return (await this.loadReplyLibraries()).active;
  }

  async replyLibraryStatus() {
    const { active, previous } = await this.loadReplyLibraries();
    return active ? {
      status: "ready", version: active.version, createdAt: active.createdAt,
      publicCount: active.publicReplies.length, privateCount: active.privateReplies.length,
      previousVersion: previous?.version ?? null
    } : { status: "missing" };
  }

  async publishReplyLibrary(input) {
    const replies = validateLibrary(input);
    const active = { ...replies, version: crypto.randomUUID(), createdAt: new Date().toISOString() };
    await this.ctx.storage.transaction(async txn => {
      const prior = await txn.get("reply-libraries");
      await txn.put("reply-libraries", { active, previous: prior?.active ?? null });
    });
    return { version: active.version, createdAt: active.createdAt };
  }

  async rollbackReplyLibrary() {
    return this.ctx.storage.transaction(async txn => {
      const libraries = await txn.get("reply-libraries");
      if (!libraries?.previous) return null;
      const { active, previous } = libraries;
      await txn.put("reply-libraries", { active: previous, previous: active });
      return { version: previous.version, createdAt: previous.createdAt };
    });
  }

  // Aggregated webhook diagnostics: never store request bodies, IDs, or secrets.
  async recordWebhook(stage, comments = 0) {
    if (!["received", "verified", "rejected_signature", "invalid_json", "invalid_payload", "oversized", "missing_secret"].includes(stage)) {
      throw new Error("Invalid webhook diagnostic stage");
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO webhook_status (stage, count, last_seen, comment_events) VALUES (?, 1, ?, ?) ON CONFLICT(stage) DO UPDATE SET count = count + 1, last_seen = excluded.last_seen, comment_events = comment_events + excluded.comment_events",
      stage, now, Math.max(0, Number(comments) || 0)
    );
  }

  async webhookStatus() {
    const rows = [...this.ctx.storage.sql.exec("SELECT stage, count, last_seen, comment_events FROM webhook_status")];
    const events = Object.fromEntries(rows.map(row => [row.stage, { count: row.count, lastSeen: row.last_seen, commentEvents: row.comment_events }]));
    return { events, lastWebhookAttempt: events.received?.lastSeen ?? null, lastVerifiedWebhook: events.verified?.lastSeen ?? null };
  }

  async claimPostResponse(mediaId, authorId, commentId, scope = "link") {
    if (![mediaId, authorId, commentId].every(id => typeof id === "string" && /^[1-9]\d{0,63}$/.test(id))) {
      throw new Error("Invalid response scope identifiers");
    }
    if (!["link", "demo"].includes(scope)) throw new Error("Invalid response scope");
    // Link rows keep the bare media ID so existing records stay valid.
    if (scope !== "link") mediaId = scope + ":" + mediaId;
    // No await between these SQLite calls. Only one comment can own this pair.
    const existing = this.ctx.storage.sql.exec(
      "SELECT comment_id FROM post_responses WHERE media_id = ? AND author_id = ?", mediaId, authorId
    ).toArray()[0];
    if (existing) return existing.comment_id;
    this.ctx.storage.sql.exec(
      "INSERT INTO post_responses (media_id, author_id, comment_id) VALUES (?, ?, ?)", mediaId, authorId, commentId
    );
    return commentId;
  }

  async reserve(commentId, action) {
    if (!/^\d{1,64}$/.test(String(commentId)) || !["public", "private"].includes(action)) {
      throw new Error("Invalid comment ID or action");
    }
    const now = new Date().toISOString();
    // Synchronous SQLite calls do not yield: another reservation cannot interleave.
    // Read the existing row instead of relying on cumulative rowsWritten metrics.
    const existing = this.ctx.storage.sql.exec(
      "SELECT status FROM reservations WHERE comment_id = ? AND action = ?",
      String(commentId), action
    ).toArray()[0];
    if (!existing) {
      this.ctx.storage.sql.exec(
        "INSERT INTO reservations (comment_id, action, status, created_at, updated_at) VALUES (?, ?, 'reserved', ?, ?)",
        String(commentId), action, now, now
      );
    }
    log("ledger_reservation_diagnostic", {
      commentId: String(commentId), action, createdByThisAttempt: !existing,
      classifiedAs: existing ? "duplicate" : "reserved"
    });
    return { reserved: !existing, previousStatus: existing?.status ?? null };
  }

  async mark(commentId, action, status) {
    if (!["sent", "failed_uncertain"].includes(status)) throw new Error("Invalid status");
    this.ctx.storage.sql.exec(
      "UPDATE reservations SET status = ?, updated_at = ? WHERE comment_id = ? AND action = ?",
      status, new Date().toISOString(), String(commentId), action
    );
  }
}
