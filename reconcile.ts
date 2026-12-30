// Pure timeline-matching helpers and SQLite queued-reply reconciler.
import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";

export const PLUGIN_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS claims (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      recipient_id TEXT NOT NULL,
      recipient_name TEXT NOT NULL,
      matched_alias TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      author_id TEXT,
      project_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      permalink TEXT NOT NULL,
      snippet TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_claims_created_at ON claims(created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_claims_recipient_created ON claims(recipient_id, created_at, id)`,
  `ALTER TABLE claims ADD COLUMN replied_at TEXT`,
  `ALTER TABLE claims ADD COLUMN reply_seq INTEGER`,
  `CREATE TABLE IF NOT EXISTS pending_replies (
      queued_message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      assistant_id TEXT NOT NULL,
      claim_ids_json TEXT NOT NULL,
      explicit_claim INTEGER NOT NULL DEFAULT 0,
      formatted_text TEXT NOT NULL,
      min_seq INTEGER NOT NULL,
      queued_at TEXT NOT NULL
    )`,
  `CREATE INDEX IF NOT EXISTS idx_pending_replies_thread ON pending_replies(thread_id, queued_at)`,
];

export interface DeliveredReplyMatch {
  seq: number;
  repliedAt: string;
}

interface PendingReplyRow {
  queued_message_id: string;
  thread_id: string;
  assistant_id: string;
  claim_ids_json: string;
  explicit_claim: number;
  formatted_text: string;
  min_seq: number;
  queued_at: string;
}

export function normalizeMessageText(raw: string): string {
  return String(raw ?? "").replace(/\r\n/g, "\n").trim();
}

export function textMatchesDeliveredReply(rowText: string, expectedText: string): boolean {
  const actual = normalizeMessageText(rowText);
  const expected = normalizeMessageText(expectedText);
  if (!actual || !expected) return false;
  if (actual === expected) return true;
  return (
    actual.startsWith(`${expected}\n\n`) ||
    actual.endsWith(`\n\n${expected}`) ||
    actual.includes(`\n\n${expected}\n\n`)
  );
}

export function findDispatchedReplyInTimeline(
  rows: readonly unknown[],
  expectedText: string,
  minSeq: number,
  fallbackIso = new Date().toISOString(),
): DeliveredReplyMatch | null {
  let best: DeliveredReplyMatch | null = null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (r.kind !== "conversation" || typeof r.messageSeq !== "number") continue;
    if (!Number.isSafeInteger(r.messageSeq) || r.messageSeq <= minSeq) continue;
    const role = typeof r.role === "string" ? r.role.toLowerCase() : "";
    if (role === "assistant" || role === "agent") continue;
    if (!textMatchesDeliveredReply(typeof r.text === "string" ? r.text : "", expectedText)) continue;
    if (best === null || r.messageSeq < best.seq) {
      const createdAtMs = typeof r.createdAt === "number" && r.createdAt > 0 ? r.createdAt : 0;
      best = {
        seq: r.messageSeq,
        repliedAt: createdAtMs ? new Date(createdAtMs).toISOString() : fallbackIso,
      };
    }
  }
  return best;
}

export function findMatchingAssistantSeq(rows: readonly unknown[], lastAssistantText: string): number | null {
  const expected = normalizeMessageText(lastAssistantText);
  let latestMatching: number | null = null;
  let latestAny: number | null = null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (r.kind !== "conversation" || typeof r.messageSeq !== "number") continue;
    const role = typeof r.role === "string" ? r.role.toLowerCase() : "";
    if (role !== "assistant" && role !== "agent") continue;
    if (latestAny === null || r.messageSeq > latestAny) latestAny = r.messageSeq;
    const text = typeof r.text === "string" ? normalizeMessageText(r.text) : "";
    if (expected && text === expected && (latestMatching === null || r.messageSeq > latestMatching)) {
      latestMatching = r.messageSeq;
    }
  }
  return latestMatching ?? latestAny;
}

export function parseClaimIdsJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

export function createPendingReplyReconciler(bb: BbPluginApi, db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const markExplicitStmt = db.prepare(
    "UPDATE claims SET replied_at = ?, reply_seq = ? WHERE id = ? AND thread_id = ? AND recipient_id = ?",
  );
  const markOpenStmt = db.prepare(
    "UPDATE claims SET replied_at = ?, reply_seq = ? WHERE id = ? AND thread_id = ? AND recipient_id = ? AND replied_at IS NULL",
  );
  const insertPendingStmt = db.prepare(
    "INSERT OR REPLACE INTO pending_replies (queued_message_id, thread_id, assistant_id, claim_ids_json, explicit_claim, formatted_text, min_seq, queued_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const deletePendingStmt = db.prepare("DELETE FROM pending_replies WHERE queued_message_id = ?");
  const deleteThreadPendingStmt = db.prepare("DELETE FROM pending_replies WHERE thread_id = ?");

  function markClaimsDelivered(p: {
    threadId: string; assistantId: string; claimIds: readonly string[];
    explicitClaim: boolean; repliedAt: string; replySeq: number;
  }): number {
    const stmt = p.explicitClaim ? markExplicitStmt : markOpenStmt;
    let marked = 0;
    for (const id of p.claimIds) {
      marked += stmt.run(p.repliedAt, p.replySeq, id, p.threadId, p.assistantId).changes;
    }
    return marked;
  }

  function settlePending(pending: PendingReplyRow, seq: number, repliedAt: string): number {
    const claimIds = parseClaimIdsJson(pending.claim_ids_json);
    let marked = 0;
    db.transaction(() => {
      marked = markClaimsDelivered({
        threadId: pending.thread_id,
        assistantId: pending.assistant_id,
        claimIds,
        explicitClaim: pending.explicit_claim === 1,
        repliedAt,
        replySeq: seq,
      });
      deletePendingStmt.run(pending.queued_message_id);
    })();
    return marked;
  }

  async function getCurrentMaxSeq(threadId: string): Promise<number> {
    try {
      const tl = await bb.sdk.threads.timeline({ threadId, segmentLimit: "1" });
      return typeof tl.maxSeq === "number" && Number.isFinite(tl.maxSeq) ? tl.maxSeq : 0;
    } catch {
      return 0;
    }
  }

  function trackQueuedReply(p: {
    queuedMessageId: string; threadId: string; assistantId: string; claimIds: readonly string[];
    explicitClaim: boolean; formattedText: string; minSeq: number; queuedAt: string;
  }): void {
    insertPendingStmt.run(
      p.queuedMessageId, p.threadId, p.assistantId, JSON.stringify(p.claimIds),
      p.explicitClaim ? 1 : 0, p.formattedText, p.minSeq, p.queuedAt,
    );
  }

  async function onMessageDispatched(queuedMessageId: string): Promise<void> {
    const pending = db
      .prepare("SELECT * FROM pending_replies WHERE queued_message_id = ?")
      .get(queuedMessageId) as PendingReplyRow | undefined;
    if (!pending) return;

    const tl = await bb.sdk.threads.timeline({ threadId: pending.thread_id, segmentLimit: "40" });
    const match = findDispatchedReplyInTimeline(tl.rows, pending.formatted_text, pending.min_seq);
    if (!match) {
      bb.log.warn(
        `message.dispatched queuedId=${queuedMessageId} thread=${pending.thread_id} not found in timeline above seq=${pending.min_seq}; leaving claims unreplied`,
      );
      return;
    }
    const marked = settlePending(pending, match.seq, match.repliedAt);
    bb.log.info(
      `queued reply reconciled queuedId=${queuedMessageId} thread=${pending.thread_id} assistant=${pending.assistant_id} seq=${match.seq} markedClaims=${marked}`,
    );
  }

  function onMessageCancelled(queuedMessageId: string, threadId: string): void {
    if (deletePendingStmt.run(queuedMessageId).changes > 0) {
      bb.log.info(`queued reply cancelled queuedId=${queuedMessageId} thread=${threadId}; claims remain unreplied`);
    }
  }

  function onThreadDeleted(threadId: string): void {
    deleteThreadPendingStmt.run(threadId);
  }

  // When dropIfMissing=false (thread.idle), never drop rows absent from queuedMessages.list
  // because GetBB hides rows in state="claimed" while the idle drain is dispatching them.
  async function reconcileThread(threadId: string, options: { dropIfMissing: boolean; signal?: AbortSignal }): Promise<void> {
    const rows = db
      .prepare("SELECT * FROM pending_replies WHERE thread_id = ? ORDER BY queued_at ASC")
      .all(threadId) as PendingReplyRow[];
    if (rows.length === 0 || options.signal?.aborted) return;

    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (!thread || thread.deletedAt !== null) {
        deleteThreadPendingStmt.run(threadId);
        return;
      }
    } catch (err) {
      if (err instanceof experimental_BbHttpError && err.status === 404) {
        deleteThreadPendingStmt.run(threadId);
        return;
      }
      throw err;
    }
    if (options.signal?.aborted) return;

    let candidates = rows;
    if (options.dropIfMissing) {
      const liveIds = new Set((await bb.sdk.threads.queuedMessages.list({ threadId })).map((q) => q.id));
      candidates = rows.filter((p) => !liveIds.has(p.queued_message_id));
      if (candidates.length === 0 || options.signal?.aborted) return;
    }

    const tl = await bb.sdk.threads.timeline({ threadId, segmentLimit: "40" });
    for (const pending of candidates) {
      if (options.signal?.aborted) return;
      const match = findDispatchedReplyInTimeline(tl.rows, pending.formatted_text, pending.min_seq);
      if (match) {
        const marked = settlePending(pending, match.seq, match.repliedAt);
        bb.log.info(
          `pending reply reconciled on sync queuedId=${pending.queued_message_id} thread=${threadId} seq=${match.seq} markedClaims=${marked}`,
        );
      } else if (options.dropIfMissing) {
        deletePendingStmt.run(pending.queued_message_id);
        bb.log.info(
          `pending reply dropped without delivery queuedId=${pending.queued_message_id} thread=${threadId}; claims remain unreplied`,
        );
      }
    }
  }

  async function reconcileAll(signal?: AbortSignal): Promise<void> {
    const threads = db.prepare("SELECT DISTINCT thread_id FROM pending_replies").all() as Array<{ thread_id: string }>;
    for (const { thread_id } of threads) {
      if (signal?.aborted) return;
      try {
        await reconcileThread(thread_id, { dropIfMissing: true, signal });
      } catch (err) {
        bb.log.warn(`pending reply reconciliation failed for thread=${thread_id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    getCurrentMaxSeq, markClaimsDelivered, trackQueuedReply,
    onMessageDispatched, onMessageCancelled, onThreadDeleted,
    reconcileThread, reconcileAll,
  };
}
