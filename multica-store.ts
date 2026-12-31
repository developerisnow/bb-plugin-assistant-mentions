// SQLite persistence, allowlist enforcement, thread binding memory, and idempotent Multica dispatch queue.
import { randomBytes } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { UUID_RE, type MulticaAgentSpec, type MulticaTargetSpec } from "./multica-types.ts";

export const MULTICA_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS multica_thread_bindings (
      thread_id TEXT PRIMARY KEY,
      target_id TEXT NOT NULL,
      issue_id TEXT NOT NULL,
      issue_key TEXT NOT NULL,
      parent_comment_id TEXT NOT NULL,
      target_label TEXT NOT NULL,
      last_agent_id TEXT,
      updated_at TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS multica_dispatches (
      id TEXT PRIMARY KEY,
      dedupe_key TEXT NOT NULL UNIQUE,
      thread_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      permalink TEXT NOT NULL,
      author_kind TEXT NOT NULL,
      agent_spec_id TEXT NOT NULL,
      agent_uuid TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      target_id TEXT,
      issue_id TEXT,
      issue_key TEXT,
      parent_comment_id TEXT,
      request_text TEXT NOT NULL,
      status TEXT NOT NULL,
      multica_comment_id TEXT,
      multica_comment_url TEXT,
      sent_notice_seq INTEGER,
      reply_comment_id TEXT,
      reply_comment_url TEXT,
      reply_seq INTEGER,
      error_message TEXT,
      created_at TEXT NOT NULL,
      sent_at TEXT,
      replied_at TEXT
    )`,
  `CREATE INDEX IF NOT EXISTS idx_multica_dispatches_status ON multica_dispatches(status, created_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_multica_dispatches_thread ON multica_dispatches(thread_id, created_at, id)`,
  `ALTER TABLE multica_dispatches ADD COLUMN unlinked_comment_id TEXT`,
  `ALTER TABLE multica_dispatches ADD COLUMN unlinked_notice_seq INTEGER`,
  `ALTER TABLE multica_dispatches ADD COLUMN timed_out_at TEXT`,
  `ALTER TABLE multica_dispatches ADD COLUMN timeout_notice_seq INTEGER`,
];

export class MulticaAccessError extends Error {
  readonly status = 403;
  readonly code: string;
  constructor(message: string, code = "forbidden") {
    super(message);
    this.name = "MulticaAccessError";
    this.code = code;
  }
}

export interface MulticaBindingRow {
  thread_id: string;
  target_id: string;
  issue_id: string;
  issue_key: string;
  parent_comment_id: string;
  target_label: string;
  last_agent_id: string | null;
  updated_at: string;
}

export interface MulticaDispatchRow {
  id: string;
  dedupe_key: string;
  thread_id: string;
  project_id: string;
  project_name: string;
  thread_title: string;
  permalink: string;
  author_kind: string;
  agent_spec_id: string;
  agent_uuid: string;
  agent_name: string;
  target_id: string | null;
  issue_id: string | null;
  issue_key: string | null;
  parent_comment_id: string | null;
  request_text: string;
  status: "awaiting_target" | "pending" | "sent" | "replied" | "timed_out" | "failed";
  multica_comment_id: string | null;
  multica_comment_url: string | null;
  sent_notice_seq: number | null;
  reply_comment_id: string | null;
  reply_comment_url: string | null;
  reply_seq: number | null;
  unlinked_comment_id: string | null;
  unlinked_notice_seq: number | null;
  timed_out_at: string | null;
  timeout_notice_seq: number | null;
  error_message: string | null;
  created_at: string;
  sent_at: string | null;
  replied_at: string | null;
}

export interface MulticaDispatchDto {
  id: string;
  threadId: string;
  projectId: string;
  projectName: string;
  threadTitle: string;
  permalink: string;
  authorKind: string;
  agentSpecId: string;
  agentUuid: string;
  agentName: string;
  targetId: string | null;
  issueId: string | null;
  issueKey: string | null;
  parentCommentId: string | null;
  requestText: string;
  status: MulticaDispatchRow["status"];
  multicaCommentId: string | null;
  multicaCommentUrl: string | null;
  sentNoticeSeq: number | null;
  replyCommentId: string | null;
  replyCommentUrl: string | null;
  replySeq: number | null;
  unlinkedCommentId: string | null;
  unlinkedNoticeSeq: number | null;
  timedOutAt: string | null;
  timeoutNoticeSeq: number | null;
  errorMessage: string | null;
  createdAt: string;
  sentAt: string | null;
  repliedAt: string | null;
}

export function toDispatchDto(r: MulticaDispatchRow): MulticaDispatchDto {
  return {
    id: r.id,
    threadId: r.thread_id,
    projectId: r.project_id,
    projectName: r.project_name,
    threadTitle: r.thread_title,
    permalink: r.permalink,
    authorKind: r.author_kind,
    agentSpecId: r.agent_spec_id,
    agentUuid: r.agent_uuid,
    agentName: r.agent_name,
    targetId: r.target_id,
    issueId: r.issue_id,
    issueKey: r.issue_key,
    parentCommentId: r.parent_comment_id,
    requestText: r.request_text,
    status: r.status,
    multicaCommentId: r.multica_comment_id,
    multicaCommentUrl: r.multica_comment_url,
    sentNoticeSeq: r.sent_notice_seq,
    replyCommentId: r.reply_comment_id,
    replyCommentUrl: r.reply_comment_url,
    replySeq: r.reply_seq,
    unlinkedCommentId: r.unlinked_comment_id ?? null,
    unlinkedNoticeSeq: r.unlinked_notice_seq ?? null,
    timedOutAt: r.timed_out_at ?? null,
    timeoutNoticeSeq: r.timeout_notice_seq ?? null,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    sentAt: r.sent_at,
    repliedAt: r.replied_at,
  };
}

function makeDispatchId(): string {
  return `mcd_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

export function createMulticaStore(db: ReturnType<BbPluginApi["storage"]["database"]>) {
  const getBindingStmt = db.prepare("SELECT * FROM multica_thread_bindings WHERE thread_id = ?");
  const upsertBindingStmt = db.prepare(`
    INSERT INTO multica_thread_bindings (
      thread_id, target_id, issue_id, issue_key, parent_comment_id, target_label, last_agent_id, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(thread_id) DO UPDATE SET
      target_id = excluded.target_id,
      issue_id = excluded.issue_id,
      issue_key = excluded.issue_key,
      parent_comment_id = excluded.parent_comment_id,
      target_label = excluded.target_label,
      last_agent_id = COALESCE(excluded.last_agent_id, multica_thread_bindings.last_agent_id),
      updated_at = excluded.updated_at
  `);
  const insertDispatchStmt = db.prepare(`
    INSERT OR IGNORE INTO multica_dispatches (
      id, dedupe_key, thread_id, project_id, project_name, thread_title, permalink,
      author_kind, agent_spec_id, agent_uuid, agent_name,
      target_id, issue_id, issue_key, parent_comment_id,
      request_text, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const getByDedupeStmt = db.prepare("SELECT * FROM multica_dispatches WHERE dedupe_key = ?");
  const getByIdStmt = db.prepare("SELECT * FROM multica_dispatches WHERE id = ?");

  function getBinding(threadId: string): MulticaBindingRow | null {
    return (getBindingStmt.get(threadId) as MulticaBindingRow | undefined) ?? null;
  }

  function findAllowedTarget(targetId: string, allowedTargets: readonly MulticaTargetSpec[]): MulticaTargetSpec {
    const key = targetId.trim().toLowerCase();
    const found = allowedTargets.find((t) => t.id.toLowerCase() === key);
    if (!found) {
      throw new MulticaAccessError(`Multica target '${targetId}' is not allowed in this workspace`, "target_forbidden");
    }
    if (!UUID_RE.test(found.parentCommentId)) {
      throw new MulticaAccessError("Target must specify an existing thread root comment UUID", "root_comment_forbidden");
    }
    return found;
  }

  function findAllowedAgent(agentSpecId: string, allowedAgents: readonly MulticaAgentSpec[]): MulticaAgentSpec {
    const key = agentSpecId.trim().toLowerCase();
    const found = allowedAgents.find((a) => a.id.toLowerCase() === key);
    if (!found) {
      throw new MulticaAccessError(`Multica agent '${agentSpecId}' is not allowed in this workspace`, "agent_forbidden");
    }
    return found;
  }

  function bindThread(p: {
    threadId: string;
    targetId: string;
    lastAgentId?: string | null;
    allowedTargets: readonly MulticaTargetSpec[];
  }): { binding: MulticaBindingRow; promoted: MulticaDispatchDto[] } {
    const target = findAllowedTarget(p.targetId, p.allowedTargets);
    const nowIso = new Date().toISOString();
    let promoted: MulticaDispatchRow[] = [];
    db.transaction(() => {
      upsertBindingStmt.run(
        p.threadId,
        target.id,
        target.issueId,
        target.issueKey,
        target.parentCommentId,
        target.label,
        p.lastAgentId ?? null,
        nowIso,
      );
      const waiting = db
        .prepare("SELECT * FROM multica_dispatches WHERE thread_id = ? AND status = 'awaiting_target' ORDER BY created_at ASC")
        .all(p.threadId) as MulticaDispatchRow[];
      if (waiting.length > 0) {
        db.prepare(
          `UPDATE multica_dispatches
           SET target_id = ?, issue_id = ?, issue_key = ?, parent_comment_id = ?, status = 'pending'
           WHERE thread_id = ? AND status = 'awaiting_target'`,
        ).run(target.id, target.issueId, target.issueKey, target.parentCommentId, p.threadId);
        promoted = waiting.map((w) => getByIdStmt.get(w.id) as MulticaDispatchRow).filter(Boolean);
      }
    })();
    return { binding: getBinding(p.threadId)!, promoted: promoted.map(toDispatchDto) };
  }

  function enqueueDispatch(p: {
    dedupeKey: string;
    threadId: string;
    projectId: string;
    projectName: string;
    threadTitle: string;
    permalink: string;
    authorKind: string;
    agent: MulticaAgentSpec;
    explicitTarget: MulticaTargetSpec | null;
    requestText: string;
    allowedAgents: readonly MulticaAgentSpec[];
    allowedTargets: readonly MulticaTargetSpec[];
  }): { created: boolean; needsTargetSelection: boolean; dispatch: MulticaDispatchDto } {
    const allowedAgent = findAllowedAgent(p.agent.id, p.allowedAgents);
    const existing = getByDedupeStmt.get(p.dedupeKey) as MulticaDispatchRow | undefined;
    if (existing) {
      return { created: false, needsTargetSelection: existing.status === "awaiting_target", dispatch: toDispatchDto(existing) };
    }

    let resolvedTarget: MulticaTargetSpec | null = null;
    if (p.explicitTarget) {
      resolvedTarget = findAllowedTarget(p.explicitTarget.id, p.allowedTargets);
    } else {
      const bound = getBinding(p.threadId);
      if (bound) {
        // Re-validate bound target against current allowlist so revoked access is never bypassed.
        resolvedTarget = findAllowedTarget(bound.target_id, p.allowedTargets);
      } else if (p.allowedTargets.length === 1) {
        resolvedTarget = findAllowedTarget(p.allowedTargets[0].id, p.allowedTargets);
      }
    }

    const nowIso = new Date().toISOString();
    const id = makeDispatchId();
    const status: MulticaDispatchRow["status"] = resolvedTarget ? "pending" : "awaiting_target";

    let created = false;
    db.transaction(() => {
      if (resolvedTarget) {
        upsertBindingStmt.run(
          p.threadId,
          resolvedTarget.id,
          resolvedTarget.issueId,
          resolvedTarget.issueKey,
          resolvedTarget.parentCommentId,
          resolvedTarget.label,
          allowedAgent.id,
          nowIso,
        );
      }
      const res = insertDispatchStmt.run(
        id,
        p.dedupeKey,
        p.threadId,
        p.projectId,
        p.projectName,
        p.threadTitle,
        p.permalink,
        p.authorKind,
        allowedAgent.id,
        allowedAgent.agentId,
        allowedAgent.name,
        resolvedTarget?.id ?? null,
        resolvedTarget?.issueId ?? null,
        resolvedTarget?.issueKey ?? null,
        resolvedTarget?.parentCommentId ?? null,
        p.requestText.trim().slice(0, 8_000),
        status,
        nowIso,
      );
      created = res.changes > 0;
    })();

    const row = (getByDedupeStmt.get(p.dedupeKey) as MulticaDispatchRow | undefined) ?? (getByIdStmt.get(id) as MulticaDispatchRow);
    return {
      created,
      needsTargetSelection: created && row.status === "awaiting_target",
      dispatch: toDispatchDto(row),
    };
  }

  function listDispatches(opts: { status?: string; threadId?: string; limit?: number } = {}): MulticaDispatchDto[] {
    const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 50)));
    const conds: string[] = [];
    const args: unknown[] = [];
    if (opts.status && opts.status !== "all") {
      conds.push("status = ?");
      args.push(opts.status);
    }
    if (opts.threadId) {
      conds.push("thread_id = ?");
      args.push(opts.threadId);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const rows = db
      .prepare(`SELECT * FROM multica_dispatches ${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
      .all(...args, limit) as MulticaDispatchRow[];
    return rows.map(toDispatchDto);
  }

  function getDispatch(id: string): MulticaDispatchDto | null {
    const row = getByIdStmt.get(id) as MulticaDispatchRow | undefined;
    return row ? toDispatchDto(row) : null;
  }

  function markSent(p: {
    dispatchId: string;
    multicaCommentId: string;
    multicaCommentUrl: string;
    sentNoticeSeq?: number | null;
  }): { changed: boolean; dispatch: MulticaDispatchDto | null } {
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE multica_dispatches
         SET status = 'sent', multica_comment_id = ?, multica_comment_url = ?, sent_notice_seq = ?, sent_at = ?, error_message = NULL
         WHERE id = ? AND status = 'pending' AND multica_comment_id IS NULL`,
      )
      .run(p.multicaCommentId, p.multicaCommentUrl, p.sentNoticeSeq ?? null, nowIso, p.dispatchId);
    return { changed: res.changes > 0, dispatch: getDispatch(p.dispatchId) };
  }

  function markReplied(p: {
    dispatchId: string;
    replyCommentId: string;
    replyCommentUrl: string;
    replySeq?: number | null;
  }): { changed: boolean; dispatch: MulticaDispatchDto | null } {
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE multica_dispatches
         SET status = 'replied', reply_comment_id = ?, reply_comment_url = ?, reply_seq = ?, replied_at = ?
         WHERE id = ? AND status = 'sent' AND reply_comment_id IS NULL`,
      )
      .run(p.replyCommentId, p.replyCommentUrl, p.replySeq ?? null, nowIso, p.dispatchId);
    return { changed: res.changes > 0, dispatch: getDispatch(p.dispatchId) };
  }

  function markUnlinkedNoticed(p: {
    dispatchId: string;
    unlinkedCommentId: string;
    unlinkedNoticeSeq?: number | null;
  }): { changed: boolean; dispatch: MulticaDispatchDto | null } {
    // Non-closing hint: keeps status = 'sent' so a later direct reply (parent_id === multica_comment_id) still delivers.
    const res = db
      .prepare(
        `UPDATE multica_dispatches
         SET unlinked_comment_id = ?, unlinked_notice_seq = ?
         WHERE id = ? AND status = 'sent' AND unlinked_comment_id IS NULL`,
      )
      .run(p.unlinkedCommentId, p.unlinkedNoticeSeq ?? null, p.dispatchId);
    return { changed: res.changes > 0, dispatch: getDispatch(p.dispatchId) };
  }

  function markTimedOut(p: {
    dispatchId: string;
    timeoutNoticeSeq?: number | null;
  }): { changed: boolean; dispatch: MulticaDispatchDto | null } {
    const nowIso = new Date().toISOString();
    const res = db
      .prepare(
        `UPDATE multica_dispatches
         SET status = 'timed_out', timed_out_at = ?, timeout_notice_seq = ?
         WHERE id = ? AND status = 'sent' AND reply_comment_id IS NULL AND timed_out_at IS NULL`,
      )
      .run(nowIso, p.timeoutNoticeSeq ?? null, p.dispatchId);
    return { changed: res.changes > 0, dispatch: getDispatch(p.dispatchId) };
  }

  function markFailed(dispatchId: string, errorMessage: string): { changed: boolean; dispatch: MulticaDispatchDto | null } {
    const res = db
      .prepare(
        `UPDATE multica_dispatches SET status = 'failed', error_message = ? WHERE id = ? AND status IN ('pending', 'awaiting_target')`,
      )
      .run(errorMessage.slice(0, 500), dispatchId);
    return { changed: res.changes > 0, dispatch: getDispatch(dispatchId) };
  }

  function hasAwaitingTarget(threadId: string): boolean {
    const row = db
      .prepare("SELECT 1 FROM multica_dispatches WHERE thread_id = ? AND status = 'awaiting_target' LIMIT 1")
      .get(threadId);
    return Boolean(row);
  }

  function counts(): Record<string, number> {
    const rows = db.prepare("SELECT status, COUNT(*) AS cnt FROM multica_dispatches GROUP BY status").all() as Array<{
      status: string;
      cnt: number;
    }>;
    const out: Record<string, number> = { awaiting_target: 0, pending: 0, sent: 0, replied: 0, timed_out: 0, failed: 0 };
    for (const r of rows) out[r.status] = r.cnt;
    return out;
  }

  return {
    getBinding,
    bindThread,
    enqueueDispatch,
    listDispatches,
    getDispatch,
    markSent,
    markReplied,
    markUnlinkedNoticed,
    markTimedOut,
    markFailed,
    hasAwaitingTarget,
    counts,
  };
}
