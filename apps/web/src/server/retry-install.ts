import type { AdminRequestContext } from "@anjuna/contracts";
import { compensatedInstallSql } from "@anjuna/factory-db";

/** Queue one retry. Copy the successful prefix only when no compensation undid it. */
export async function queueInstallRetry(
  db: D1Database, sourceId: string, ctx: AdminRequestContext,
): Promise<string | null> {
  const terminal = await db.prepare("SELECT 1 FROM install_receipts WHERE install_id=? AND status IN ('failed','ok') LIMIT 1")
    .bind(sourceId).first();
  const now = new Date().toISOString();
  // One successor per receipted attempt, even if two requests overlap a fast failure.
  // A never-live brand retries only its latest revision: an older one holds a ZIP that Fast Mode replaced, and its receipts belong to that ZIP.
  // Further retries use the successor's ID, keeping the original evidence intact.
  const digest = terminal ? await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sourceId)) : null;
  const retryId = digest
    ? `ins_retry_${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32)}`
    : sourceId;
  const eligible = `status='failed'
    AND EXISTS (SELECT 1 FROM brands b WHERE b.brand_id=installs.brand_id
      AND b.status IN ('draft','live','failed') AND b.current_revision_id IS installs.from_revision_id
      AND (b.current_revision_id IS NOT NULL OR installs.to_revision_id IS NULL
        OR installs.to_revision_id = (SELECT r.revision_id FROM brand_revisions r WHERE r.brand_id=b.brand_id ORDER BY r.revision DESC LIMIT 1)))
    AND NOT EXISTS (SELECT 1 FROM installs active WHERE active.brand_id=installs.brand_id AND active.status IN ('queued','running'))`;
  const claim = terminal
    ? db.prepare(`INSERT OR IGNORE INTO installs
        (install_id,brand_id,kind,status,from_revision_id,to_revision_id,rollback_record_json,started_by,started_role,started_at)
        SELECT ?,brand_id,kind,'queued',from_revision_id,to_revision_id,rollback_record_json,started_by,started_role,?
        FROM installs WHERE install_id=? AND ${eligible}`)
      .bind(retryId, now, sourceId)
    : db.prepare(`UPDATE installs SET status='queued',error=NULL,finished_at=NULL WHERE install_id=? AND ${eligible}`)
      .bind(sourceId);
  const audit = db.prepare(`INSERT INTO audit_log (actor_id,actor_role,action,entity_type,entity_id,after_json,created_at)
    SELECT ?,?,?,'install',?,json_object('retry_of',?,'kind',kind,'brand_id',brand_id),? FROM installs WHERE install_id=? AND changes()=1`)
    .bind(ctx.actor_id, ctx.actor_role, terminal ? "install.start" : "install.retry", retryId, sourceId, now, retryId);
  // The receipt copy must commit atomically with the claim: a crash between claim and copy
  // would leave the successor without its validated prefix and silently re-run the
  // successful steps. OR IGNORE keeps it harmless when a concurrent claim already won.
  // A compensation (installs row or ok rollback receipt naming it) detached domains and
  // paused or redeployed the runtime, so those ok receipts no longer hold: copy nothing.
  const statements = [claim, audit];
  if (terminal) {
    statements.push(db.prepare(`INSERT OR IGNORE INTO install_receipts (install_id,step,status,output_json,created_at)
      SELECT ?,step,status,output_json,created_at FROM install_receipts
      WHERE install_id=? AND status='ok' AND step!='rollback'
        AND id < COALESCE((SELECT MIN(id) FROM install_receipts WHERE install_id=? AND status='failed'),9223372036854775807)
        AND EXISTS (SELECT 1 FROM installs WHERE install_id=?)
        AND NOT ${compensatedInstallSql("?")}`)
      .bind(retryId, sourceId, sourceId, retryId, sourceId, sourceId));
  }
  const [claimed] = await db.batch(statements);
  if (claimed!.meta.changes !== 1) return null;
  return retryId;
}
