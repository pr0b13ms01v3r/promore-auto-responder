import { DurableObject } from "cloudflare:workers";
const LOG_VERSION = "202610270246";

// Durable Object is the authoritative, persistent deduplication ledger.
// Reservations are intentionally never auto-expired: ambiguous Meta outcomes
// must be reviewed rather than risk a second customer-facing send.
export class PromoreCommentLedger extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reservations (comment_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (comment_id, action))"
    );
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS webhook_status (stage TEXT PRIMARY KEY, count INTEGER NOT NULL, last_seen TEXT NOT NULL, comment_events INTEGER NOT NULL DEFAULT 0)");
  }

  // Aggregated webhook diagnostics: never store request bodies, IDs, or secrets.
  async recordWebhook(stage, comments = 0) {
    if (!["received", "verified", "rejected_signature", "invalid_json", "oversized", "missing_secret"].includes(stage)) {
      throw new Error("Invalid webhook diagnostic stage");
    }
    const now = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO webhook_status (stage, count, last_seen, comment_events) VALUES (?, 1, ?, ?) ON CONFLICT(stage) DO UPDATE SET count = count + 1, last_seen = excluded.last_seen, comment_events = comment_events + excluded.comment_events",
      stage, now, Math.max(0, Number(comments) || 0)
    );
    return { ok: true };
  }

  async webhookStatus() {
    const rows = [...this.ctx.storage.sql.exec("SELECT stage, count, last_seen, comment_events FROM webhook_status")];
    const events = Object.fromEntries(rows.map(row => [row.stage, { count: row.count, lastSeen: row.last_seen, commentEvents: row.comment_events }]));
    return { events, lastWebhookAttempt: events.received?.lastSeen ?? null, lastVerifiedWebhook: events.verified?.lastSeen ?? null };
  }

  async reserve(commentId, action) {
    if (!/^\d{1,64}$/.test(String(commentId)) || !["public", "private"].includes(action)) {
      throw new Error("Invalid comment ID or action");
    }
    const now = new Date().toISOString();
    const before = [...this.ctx.storage.sql.exec(
      "SELECT status, created_at FROM reservations WHERE comment_id = ? AND action = ?",
      String(commentId), action
    )][0] ?? null;
    const result = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO reservations (comment_id, action, status, created_at, updated_at) VALUES (?, ?, 'reserved', ?, ?)",
      String(commentId), action, now, now
    );
    const after = [...this.ctx.storage.sql.exec(
      "SELECT status, created_at FROM reservations WHERE comment_id = ? AND action = ?",
      String(commentId), action
    )][0] ?? null;
    // rowsWritten is cumulative in Cloudflare SQLite, not the insert count.
    // These synchronous SQL calls run without yielding, so checking before/after
    // correctly distinguishes a new reservation from an existing one.
    const reserved = !before && Boolean(after);
    if (!after) throw new Error("Reservation missing after insert");
    const diagnostics = {
      event: "ledger_reservation_diagnostic",
      version: LOG_VERSION,
      commentId: String(commentId),
      action,
      existedBefore: Boolean(before),
      previousStatus: before?.status ?? null,
      rowsWritten: result.rowsWritten ?? null,
      rowsWrittenType: typeof result.rowsWritten,
      existsAfter: Boolean(after),
      statusAfter: after?.status ?? null,
      createdByThisAttempt: reserved,
      classifiedAs: reserved ? "reserved" : "duplicate"
    };
    console.log(JSON.stringify(diagnostics));
    return { reserved, status: reserved ? "reserved" : "duplicate", diagnostics };
  }

  async mark(commentId, action, status) {
    if (!["sent", "failed_uncertain"].includes(status)) throw new Error("Invalid status");
    this.ctx.storage.sql.exec(
      "UPDATE reservations SET status = ?, updated_at = ? WHERE comment_id = ? AND action = ?",
      status, new Date().toISOString(), String(commentId), action
    );
    return { ok: true };
  }
}
