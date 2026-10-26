// Durable Object is the authoritative, persistent deduplication ledger.
// Reservations are intentionally never auto-expired: ambiguous Meta outcomes
// must be reviewed rather than risk a second customer-facing send.
export class PromoreCommentLedger {
  constructor(ctx) {
    this.ctx = ctx;
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS reservations (comment_id TEXT NOT NULL, action TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (comment_id, action))"
    );
  }

  async reserve(commentId, action) {
    if (!/^\\d{1,64}$/.test(String(commentId)) || !["public", "private"].includes(action)) {
      throw new Error("Invalid comment ID or action");
    }
    const now = new Date().toISOString();
    const result = this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO reservations (comment_id, action, status, created_at, updated_at) VALUES (?, ?, 'reserved', ?, ?)",
      String(commentId), action, now, now
    );
    const reserved = result.rowsWritten === 1;
    return { reserved, status: reserved ? "reserved" : "duplicate" };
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
