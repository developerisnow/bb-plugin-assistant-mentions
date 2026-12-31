import { createHash, randomBytes } from "node:crypto";
import { experimental_BbHttpError, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { registerAssistantMentionsCli, toDto, type ClaimRow } from "./cli.ts";
import { registerMulticaProvider } from "./multica-provider.ts";
import { DEFAULT_MULTICA_CONFIG, MULTICA_SETTINGS_DESCRIPTORS, parseMulticaConfig } from "./multica-settings.ts";
import { MULTICA_MIGRATIONS } from "./multica-store.ts";
import { isMulticaBridgeMessage, type MulticaConfig } from "./multica-types.ts";
import {
  DEFAULT_ASSISTANTS, DEFAULT_ASSISTANTS_JSON, DEFAULT_MENTION_LABEL,
  buildSnippet, buildThreadPermalink, extractMentions, extractUserDispatchText,
  formatAssistantReply, parseAssistantsJson, resolveReplyHeader, type AssistantSpec,
} from "./parser.ts";
import {
  PLUGIN_MIGRATIONS,
  createPendingReplyReconciler,
  findMatchingAssistantSeq,
} from "./reconcile.ts";

const PLUGIN_VERSION = "0.7.4";
const THREAD_ID_RE = /^thr_[a-z0-9]+$/i;
const CLAIM_ID_RE = /^clm_[a-z0-9_]+$/i;
const MAX_MSG_CHARS = 8_000;
const MAX_THREAD_BUDGET = 80_000;

interface ThreadConversationItem {
  seq: number;
  id: string;
  role: string;
  createdAt: string;
  createdAtMs: number;
  text: string;
  textTruncated: boolean;
}

function clipText(raw: string, max: number): { text: string; truncated: boolean } {
  const s = String(raw ?? "");
  return s.length > max ? { text: `${s.slice(0, max)}…`, truncated: true } : { text: s, truncated: false };
}

function makeClaimId(): string {
  return `clm_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    publicUrl: {
      type: "string",
      label: "Public GetBB URL",
      description: "Base HTTPS URL used in thread permalinks sent to external assistants (e.g. https://bb.example.com).",
      default: bb.server.experimental_appUrl ?? "",
      experimental_schema: z
        .string()
        .refine((v) => v === "" || /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(v.trim()), {
          message: "Must be empty or a valid http(s) URL",
        }),
    },
    mentionLabel: {
      type: "string",
      label: "Mention Menu Label",
      description: "Section heading shown in the composer @ mention autocomplete menu.",
      default: DEFAULT_MENTION_LABEL,
      experimental_schema: z.string().trim().min(1).max(80),
    },
    assistants: {
      type: "string",
      label: "Assistants Registry (JSON)",
      description: "JSON array of { id, name, description, aliases[], replyHeader? } entries matched on @alias and offered in composer @ autocomplete.",
      experimental_multiline: true,
      default: DEFAULT_ASSISTANTS_JSON,
      experimental_schema: z.string().superRefine((val, ctx) => {
        const res = parseAssistantsJson(val);
        if (!res.ok) ctx.addIssue({ code: "custom", message: res.error });
      }),
    },
    ...MULTICA_SETTINGS_DESCRIPTORS,
  });

  const db = bb.storage.database();
  bb.storage.migrate(db, [...PLUGIN_MIGRATIONS, ...MULTICA_MIGRATIONS]);
  const reconciler = createPendingReplyReconciler(bb, db);

  let currentPublicUrl = bb.server.experimental_appUrl ?? "";
  let currentMentionLabel = DEFAULT_MENTION_LABEL;
  let currentAssistants: AssistantSpec[] = DEFAULT_ASSISTANTS;
  let currentMultica: MulticaConfig = { ...DEFAULT_MULTICA_CONFIG };

  const applySettings = (vals: Record<string, unknown>) => {
    const str = (k: string, fb = "") => (typeof vals[k] === "string" ? String(vals[k]).trim() : fb);
    currentPublicUrl = str("publicUrl") || (bb.server.experimental_appUrl ?? "").trim();
    currentMentionLabel = str("mentionLabel") || DEFAULT_MENTION_LABEL;
    const parsed = parseAssistantsJson(str("assistants", "[]"));
    if (parsed.ok) currentAssistants = parsed.assistants;
    else bb.log.warn(`Invalid assistants setting; keeping previous registry: ${parsed.error}`);
    currentMultica = parseMulticaConfig(vals, currentMultica);
  };

  applySettings(await settings.get());
  settings.onChange((next) => applySettings(next));
  const multica = registerMulticaProvider({ bb, db, getConfig: () => currentMultica });

  const projectNameCache = new Map<string, { name: string; at: number }>();
  async function resolveProjectName(projectId: string, knownName?: string | null): Promise<string> {
    if (knownName && knownName.trim()) {
      projectNameCache.set(projectId, { name: knownName.trim(), at: Date.now() });
      return knownName.trim();
    }
    const cached = projectNameCache.get(projectId);
    if (cached && Date.now() - cached.at < 300_000) return cached.name;
    try {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      for (const p of projects) {
        projectNameCache.set(p.id, { name: p.name, at: Date.now() });
      }
      return projectNameCache.get(projectId)?.name ?? projectId;
    } catch {
      return cached?.name ?? projectId;
    }
  }

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO claims (
      id, dedupe_key, recipient_id, recipient_name, matched_alias,
      source_kind, author_kind, author_id,
      project_id, project_name, thread_id, thread_title,
      permalink, snippet, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const recentDispatchClaimStmt = db.prepare(`
    SELECT 1 FROM claims
    WHERE thread_id = ? AND recipient_id = ? AND source_kind = 'message.dispatch'
      AND snippet = ? AND created_at >= ? AND created_at <= ?
    LIMIT 1
  `);

  function recordClaims(params: {
    text: string;
    blocks?: readonly unknown[];
    sourceKind: "thread.idle" | "message.dispatch";
    dedupePrefix: string;
    authorKind: string;
    authorId: string | null;
    projectId: string;
    projectName: string;
    threadId: string;
    threadTitle: string;
    messageSeq?: number | null;
    queuedCreatedAtMs?: number | null;
  }): number {
    if (isMulticaBridgeMessage(params.text)) return 0;
    const matches = extractMentions({ text: params.text, blocks: params.blocks }, currentAssistants);
    if (matches.length === 0) return 0;

    const nowIso = new Date().toISOString();
    const permalink = buildThreadPermalink(currentPublicUrl, params.projectId, params.threadId, params.messageSeq);
    const snippet = buildSnippet(params.text);
    const cleanTitle = (params.threadTitle || params.threadId).trim();
    const queuedWindowStart =
      typeof params.queuedCreatedAtMs === "number" && Number.isFinite(params.queuedCreatedAtMs)
        ? new Date(params.queuedCreatedAtMs - 15_000).toISOString()
        : null;
    const queuedWindowEnd =
      typeof params.queuedCreatedAtMs === "number" && Number.isFinite(params.queuedCreatedAtMs)
        ? new Date(params.queuedCreatedAtMs + 5_000).toISOString()
        : null;
    let inserted = 0;

    for (const match of matches) {
      if (
        params.sourceKind === "message.dispatch" &&
        queuedWindowStart !== null &&
        queuedWindowEnd !== null &&
        recentDispatchClaimStmt.get(params.threadId, match.assistant.id, snippet, queuedWindowStart, queuedWindowEnd)
      ) {
        continue;
      }
      const dedupeKey = `${params.dedupePrefix}:${match.assistant.id}`;
      const id = makeClaimId();
      const info = insertStmt.run(
        id,
        dedupeKey,
        match.assistant.id,
        match.assistant.name,
        match.matchedAlias,
        params.sourceKind,
        params.authorKind,
        params.authorId,
        params.projectId,
        params.projectName,
        params.threadId,
        cleanTitle,
        permalink,
        snippet,
        nowIso,
      );
      if (info.changes > 0) {
        inserted++;
        bb.log.info(
          `claim recorded id=${id} recipient=${match.assistant.id} alias=${match.matchedAlias} via=${match.via} source=${params.sourceKind} thread=${params.threadId}`,
        );
      }
    }
    return inserted;
  }

  // 1. Composer @ mention autocomplete (no frontend bundle required)
  bb.ui.registerMentionProvider({
    id: "assistant",
    label: currentMentionLabel,
    triggers: ["@"],
    search({ query }) {
      const q = query.trim().toLowerCase();
      const labelHit = Boolean(q) && currentMentionLabel.toLowerCase().includes(q);
      return currentAssistants
        .filter((a) => !q || labelHit || a.id.includes(q) || a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q) || a.aliases.some((x) => x.toLowerCase().includes(q)))
        .map((a) => ({
          id: a.id,
          title: a.name,
          subtitle: a.description || a.aliases.map((x) => `@${x}`).join(", "),
        }));
    },
    resolve(itemId) {
      const found = currentAssistants.find((a) => a.id === itemId.toLowerCase());
      if (!found) {
        return { context: `Assistant mention (${itemId}) is no longer configured.` };
      }
      const handles = found.aliases.map((x) => `@${x}`).join(", ");
      return {
        context: [
          `External assistant mentioned: ${found.name} (id: ${found.id}, handles: ${handles}).`,
          `Contract: the assistant receives a notification with this thread URL and replies in this thread.`,
          `Avoid echo loops: do not re-mention ${found.aliases[0] ? `\`@${found.aliases[0]}\`` : found.name} unless a new review is needed; wrap quoted handles in backticks or add \`[no-ping]\` when citing them.`,
        ].join("\n"),
      };
    },
  });

  // Match lastAssistantText to a conversation row (fail-open) so thread.idle permalinks anchor to #msg=<seq>.
  async function resolveAssistantMessageSeq(threadId: string, lastAssistantText: string): Promise<number | null> {
    try {
      const tl = await bb.sdk.threads.timeline({ threadId, segmentLimit: "10" });
      return findMatchingAssistantSeq(tl.rows, lastAssistantText);
    } catch {
      return null;
    }
  }

  // 2. Capture coding-agent replies when a turn completes (thread.idle)
  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    try {
      if (thread.deletedAt === null) {
        await reconciler.reconcileThread(thread.id, { dropIfMissing: false });
      }
      if (!lastAssistantText || !lastAssistantText.trim()) return;
      if (thread.deletedAt !== null || thread.visibility === "hidden") return;
      const [projectName, messageSeq] = await Promise.all([
        resolveProjectName(thread.projectId),
        resolveAssistantMessageSeq(thread.id, lastAssistantText),
      ]);
      const threadTitle = thread.title || thread.titleFallback || thread.id;
      const dedupePrefix = `idle:${thread.id}:${thread.updatedAt}:${shortHash(lastAssistantText)}`;
      recordClaims({
        text: lastAssistantText,
        sourceKind: "thread.idle",
        dedupePrefix,
        authorKind: "agent",
        authorId: null,
        projectId: thread.projectId,
        projectName,
        threadId: thread.id,
        threadTitle,
        messageSeq,
      });
      // Multica dispatches are strictly human-initiated (message.dispatch, initiator === "user");
      // model replies on thread.idle must never trigger Multica comments or agent runs.
    } catch (err) {
      bb.log.error(`thread.idle handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // 2b. Reconcile queued replies only after dispatch/cancellation/thread lifecycle events
  bb.events.on("message.dispatched", async ({ entry }) => {
    try {
      await reconciler.onMessageDispatched(entry.id);
    } catch (err) {
      bb.log.error(`message.dispatched handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bb.events.on("message.cancelled", ({ entry }) => {
    try {
      reconciler.onMessageCancelled(entry.id, entry.threadId);
    } catch (err) {
      bb.log.error(`message.cancelled handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bb.events.on("thread.deleted", ({ thread }) => {
    try {
      reconciler.onThreadDeleted(thread.id);
    } catch (err) {
      bb.log.error(`thread.deleted handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bb.events.on("thread.archived", async ({ thread }) => {
    try {
      await reconciler.reconcileThread(thread.id, { dropIfMissing: true });
    } catch (err) {
      bb.log.error(`thread.archived handler error: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  bb.background.service("pending-reply-reconciler", {
    async start(signal) {
      await reconciler.reconcileAll(signal);
    },
  });

  // 3. Capture user/agent dispatched messages (fail-open: ALWAYS returns proceed)
  bb.experimental_hooks.on("message.dispatch", (ctx) => {
    try {
      if (ctx.thread.deletedAt === null && ctx.thread.visibility !== "hidden") {
        const blocks = ctx.input?.blocks;
        const text = extractUserDispatchText(ctx.input);
        if (text.trim() || (Array.isArray(blocks) && blocks.length > 0)) {
          const projectName = ctx.project?.name || projectNameCache.get(ctx.thread.projectId)?.name || ctx.thread.projectId;
          if (ctx.project?.name) {
            projectNameCache.set(ctx.thread.projectId, { name: ctx.project.name, at: Date.now() });
          }
          const threadTitle = ctx.thread.title || ctx.thread.titleFallback || ctx.thread.id;
          const queuedFirst = ctx.queuedMessages?.[0];
          const queuedId = queuedFirst?.id;
          const bucket = Math.floor(Date.now() / 5_000);
          const dedupePrefix = queuedId
            ? `dispatch:q:${queuedId}`
            : `dispatch:${ctx.thread.id}:${bucket}:${shortHash(text + JSON.stringify(blocks ?? []))}`;
          recordClaims({
            text,
            blocks,
            sourceKind: "message.dispatch",
            dedupePrefix,
            authorKind: ctx.initiator || "user",
            authorId: ctx.senderThreadId ?? null,
            projectId: ctx.thread.projectId,
            projectName,
            threadId: ctx.thread.id,
            threadTitle,
            queuedCreatedAtMs: queuedFirst?.createdAt ?? null,
          });
          multica.captureFromMessage({
            text,
            blocks,
            sourceKind: "message.dispatch",
            dedupePrefix,
            authorKind: ctx.initiator || "user",
            senderThreadId: ctx.senderThreadId ?? null,
            originPluginId: ctx.originPluginId ?? null,
            projectId: ctx.thread.projectId,
            projectName,
            threadId: ctx.thread.id,
            threadTitle,
            permalink: buildThreadPermalink(currentPublicUrl, ctx.thread.projectId, ctx.thread.id),
          });
        }
      }
    } catch (err) {
      bb.log.error(`message.dispatch observer error: ${err instanceof Error ? err.message : String(err)}`);
    }
    return { action: "proceed" };
  });

  // 4. Token-authenticated HTTP endpoints for external comment relays
  bb.http.route(
    "GET",
    "/health",
    (c) => {
      const countRow = db.prepare("SELECT COUNT(*) AS count FROM claims").get() as { count: number } | undefined;
      return c.json({
        ok: true,
        pluginId: bb.pluginId,
        version: PLUGIN_VERSION,
        publicUrl: currentPublicUrl,
        assistantsCount: currentAssistants.length,
        claimsCount: countRow?.count ?? 0,
        serverTime: new Date().toISOString(),
      });
    },
    { auth: "token" },
  );

  bb.http.route(
    "GET",
    "/assistants",
    (c) => {
      return c.json({
        ok: true,
        assistants: currentAssistants,
      });
    },
    { auth: "token" },
  );

  bb.http.route(
    "GET",
    "/claims",
    (c) => {
      const sinceRaw = c.req.query("since")?.trim() || "";
      const recipientRaw = c.req.query("recipient")?.trim().toLowerCase() || "";
      const limitRaw = Number(c.req.query("limit") ?? "100");
      const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.trunc(limitRaw))) : 100;

      if (sinceRaw && !Number.isFinite(Date.parse(sinceRaw))) {
        return c.json({ ok: false, error: "invalid since ISO timestamp" }, 400);
      }

      const conditions: string[] = [];
      const args: unknown[] = [];
      if (sinceRaw) {
        conditions.push("created_at >= ?");
        args.push(new Date(Date.parse(sinceRaw)).toISOString());
      }
      if (recipientRaw) {
        conditions.push("recipient_id = ?");
        args.push(recipientRaw);
      }
      const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
      const rows = db
        .prepare(`SELECT * FROM claims ${where} ORDER BY created_at ASC, id ASC LIMIT ?`)
        .all(...args, limit + 1) as ClaimRow[];
      const truncated = rows.length > limit;
      const slice = truncated ? rows.slice(0, limit) : rows;

      return c.json({
        ok: true,
        claims: slice.map(toDto),
        truncated,
        serverTime: new Date().toISOString(),
      });
    },
    { auth: "token" },
  );

  bb.http.route(
    "GET",
    "/claim",
    (c) => {
      const id = c.req.query("id")?.trim() || "";
      if (!id) return c.json({ ok: false, error: "missing id" }, 400);
      const row = db.prepare("SELECT * FROM claims WHERE id = ?").get(id) as ClaimRow | undefined;
      if (!row) return c.json({ ok: false, error: "claim_not_found" }, 404);
      return c.json({ ok: true, claim: toDto(row) });
    },
    { auth: "token" },
  );

  bb.http.route(
    "GET",
    "/thread",
    async (c) => {
      const threadId = c.req.query("id")?.trim() || "";
      if (!THREAD_ID_RE.test(threadId)) {
        return c.json({ ok: false, error: "invalid thread id (expected thr_...)" }, 400);
      }
      const sinceRaw = c.req.query("since")?.trim() || "";
      const msgRaw = c.req.query("msg")?.trim() || "";
      const limitRaw = Number(c.req.query("limit") ?? "20");
      const limit = Number.isFinite(limitRaw) ? Math.min(50, Math.max(1, Math.trunc(limitRaw))) : 20;

      let sinceSeq: number | null = null;
      let sinceMs: number | null = null;
      if (sinceRaw) {
        if (/^\d+$/.test(sinceRaw)) {
          sinceSeq = Number(sinceRaw);
        } else {
          const ms = Date.parse(sinceRaw);
          if (!Number.isFinite(ms)) return c.json({ ok: false, error: "since must be a seq integer or ISO timestamp" }, 400);
          sinceMs = ms;
        }
      }

      let msgAnchor: number | null = null;
      if (msgRaw) {
        if (!/^[1-9]\d*$/.test(msgRaw)) return c.json({ ok: false, error: "msg must be a positive integer seq" }, 400);
        msgAnchor = Number(msgRaw);
      }

      let thread;
      try {
        thread = await bb.sdk.threads.get({ threadId });
      } catch (err) {
        if (err instanceof experimental_BbHttpError && err.status === 404) {
          return c.json({ ok: false, error: "thread_not_found" }, 404);
        }
        throw err;
      }
      if (!thread || thread.deletedAt !== null) {
        return c.json({ ok: false, error: "thread_not_found" }, 404);
      }

      const [timeline, projectName] = await Promise.all([
        bb.sdk.threads.timeline({ threadId, segmentLimit: "40" }),
        resolveProjectName(thread.projectId),
      ]);

      const bySeq = new Map<number, ThreadConversationItem>();
      const pushConvRow = (row: unknown) => {
        if (!row || typeof row !== "object") return;
        const r = row as Record<string, unknown>;
        if (r.kind !== "conversation" || typeof r.messageSeq !== "number" || typeof r.id !== "string") return;
        const createdAtMs = typeof r.createdAt === "number" ? r.createdAt : 0;
        const clipped = clipText(typeof r.text === "string" ? r.text : "", MAX_MSG_CHARS);
        bySeq.set(r.messageSeq, {
          seq: r.messageSeq,
          id: r.id,
          role: typeof r.role === "string" ? r.role : typeof r.initiator === "string" ? r.initiator : "unknown",
          createdAt: createdAtMs ? new Date(createdAtMs).toISOString() : "",
          createdAtMs,
          text: clipped.text,
          textTruncated: clipped.truncated,
        });
      };

      for (const row of timeline.rows) {
        pushConvRow(row);
      }

      if (msgAnchor !== null && !bySeq.has(msgAnchor)) {
        try {
          const anchorRes = await bb.sdk.threads.message({ threadId, seq: msgAnchor, before: 2, after: 4 });
          for (const row of [...anchorRes.before, anchorRes.message, ...anchorRes.after]) {
            pushConvRow(row);
          }
        } catch (err) {
          if (!(err instanceof experimental_BbHttpError && err.status === 404)) throw err;
        }
      }

      const allConv = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      let candidate: ThreadConversationItem[];
      let olderOmitted = 0;
      let more = false;

      if (sinceSeq !== null) {
        const after = allConv.filter((m) => m.seq > sinceSeq);
        candidate = after.slice(0, limit);
        more = after.length > candidate.length;
      } else if (sinceMs !== null) {
        const after = allConv.filter((m) => m.createdAtMs > sinceMs);
        candidate = after.slice(0, limit);
        more = after.length > candidate.length;
      } else if (msgAnchor !== null) {
        const idx = allConv.findIndex((m) => m.seq >= msgAnchor);
        const start = idx < 0 ? Math.max(0, allConv.length - limit) : Math.max(0, idx - 2);
        olderOmitted = start;
        candidate = allConv.slice(start, start + limit);
        more = start + candidate.length < allConv.length;
      } else {
        const start = Math.max(0, allConv.length - limit);
        olderOmitted = start;
        candidate = allConv.slice(start);
      }

      let budget = MAX_THREAD_BUDGET;
      const kept: Array<Omit<ThreadConversationItem, "createdAtMs">> = [];
      for (const m of candidate) {
        budget -= m.text.length;
        if (budget < 0 && kept.length > 0) {
          more = true;
          break;
        }
        kept.push({
          seq: m.seq,
          id: m.id,
          role: m.role,
          createdAt: m.createdAt,
          text: m.text,
          textTruncated: m.textTruncated,
        });
      }

      const lastKept = kept.at(-1);
      const latestOverall = allConv.at(-1);
      const nextSinceSeq = lastKept ? lastKept.seq : sinceSeq !== null ? sinceSeq : latestOverall ? latestOverall.seq : 0;
      const nextSinceIso = lastKept
        ? lastKept.createdAt
        : sinceMs !== null
          ? new Date(sinceMs).toISOString()
          : latestOverall
            ? latestOverall.createdAt
            : null;

      const claims = (
        db
          .prepare("SELECT * FROM claims WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 10")
          .all(threadId) as ClaimRow[]
      ).map(toDto);

      return c.json({
        ok: true,
        thread: {
          id: thread.id,
          projectId: thread.projectId,
          projectName,
          title: thread.title || thread.titleFallback || thread.id,
          status: thread.status,
          permalink: buildThreadPermalink(currentPublicUrl, thread.projectId, thread.id),
          createdAt: new Date(thread.createdAt).toISOString(),
          updatedAt: new Date(thread.updatedAt).toISOString(),
          maxSeq: timeline.maxSeq,
        },
        messages: kept,
        returned: kept.length,
        totalConversationMessages: allConv.length,
        olderOmitted,
        more,
        nextSinceSeq,
        nextSinceIso,
        claims,
      });
    },
    { auth: "token" },
  );

  const replyBodySchema = z
    .object({
      threadId: z.string().regex(THREAD_ID_RE),
      assistant: z.string().min(1).max(32),
      text: z.string().min(1).max(16_000),
      claimId: z.string().regex(CLAIM_ID_RE).optional(),
      mode: z.enum(["queue-if-active", "steer-if-active", "auto"]).default("queue-if-active"),
    })
    .strict();

  bb.http.route(
    "POST",
    "/reply",
    async (c) => {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ ok: false, error: "invalid JSON body" }, 400);
      }
      const parsed = replyBodySchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid request" }, 400);
      }
      const { threadId, claimId, mode } = parsed.data;
      const assistantId = parsed.data.assistant.trim().toLowerCase();
      const assistantSpec = currentAssistants.find((a) => a.id === assistantId);
      if (!assistantSpec) {
        return c.json({ ok: false, error: `unknown assistant '${assistantId}'` }, 400);
      }

      const header = resolveReplyHeader(assistantSpec.id, assistantSpec.replyHeader);
      let formattedText: string;
      try {
        formattedText = formatAssistantReply(assistantSpec.id, parsed.data.text, assistantSpec.replyHeader);
      } catch (err) {
        return c.json({ ok: false, error: err instanceof Error ? err.message : "invalid reply text" }, 400);
      }

      if (claimId) {
        const claimRow = db
          .prepare("SELECT id, thread_id, recipient_id FROM claims WHERE id = ?")
          .get(claimId) as { id: string; thread_id: string; recipient_id: string } | undefined;
        if (!claimRow) {
          return c.json({ ok: false, error: "claim_not_found" }, 404);
        }
        if (claimRow.thread_id !== threadId || claimRow.recipient_id !== assistantSpec.id) {
          return c.json({ ok: false, error: "claimId does not match threadId and assistant" }, 400);
        }
      }

      let thread;
      try {
        thread = await bb.sdk.threads.get({ threadId });
      } catch (err) {
        if (err instanceof experimental_BbHttpError && err.status === 404) {
          return c.json({ ok: false, error: "thread_not_found" }, 404);
        }
        throw err;
      }
      if (!thread || thread.deletedAt !== null) {
        return c.json({ ok: false, error: "thread_not_found" }, 404);
      }

      const targetClaimIds: string[] = claimId
        ? [claimId]
        : (
            db
              .prepare("SELECT id FROM claims WHERE thread_id = ? AND recipient_id = ? AND replied_at IS NULL")
              .all(threadId, assistantSpec.id) as Array<{ id: string }>
          ).map((r) => r.id);

      const minSeqBeforeSend = await reconciler.getCurrentMaxSeq(threadId);

      const sent = await bb.sdk.threads.send({
        threadId,
        input: [{ type: "text", text: formattedText, mentions: [] }],
        mode,
        originPluginId: bb.pluginId,
      });

      const nowIso = new Date().toISOString();
      const messageSequence = sent.delivery === "sent" ? sent.messageSequence : null;
      const queuedMessageId = sent.delivery === "queued" ? sent.queuedMessage.id : null;
      let markedClaims = 0;
      let pendingClaims = 0;

      if (sent.delivery === "sent") {
        if (typeof messageSequence === "number" && Number.isSafeInteger(messageSequence)) {
          markedClaims = reconciler.markClaimsDelivered({
            threadId,
            assistantId: assistantSpec.id,
            claimIds: targetClaimIds,
            explicitClaim: Boolean(claimId),
            repliedAt: nowIso,
            replySeq: messageSequence,
          });
        }
      } else if (queuedMessageId && targetClaimIds.length > 0) {
        reconciler.trackQueuedReply({
          queuedMessageId,
          threadId,
          assistantId: assistantSpec.id,
          claimIds: targetClaimIds,
          explicitClaim: Boolean(claimId),
          formattedText,
          minSeq: minSeqBeforeSend,
          queuedAt: nowIso,
        });
        pendingClaims = targetClaimIds.length;
      }

      bb.log.info(
        `reply ${sent.delivery} thread=${threadId} assistant=${assistantSpec.id} seq=${messageSequence ?? "queued"} markedClaims=${markedClaims} pendingClaims=${pendingClaims}`,
      );

      return c.json({
        ok: true,
        threadId: thread.id,
        projectId: thread.projectId,
        permalink: buildThreadPermalink(currentPublicUrl, thread.projectId, thread.id),
        assistant: assistantSpec.id,
        header,
        delivery: sent.delivery,
        messageSequence,
        queuedMessageId,
        markedClaims,
        pendingClaims,
      });
    },
    { auth: "token" },
  );

  // 5. CLI subcommands for operators and coding agents
  registerAssistantMentionsCli(bb, db, () => currentAssistants, {
    getMulticaConfig: () => currentMultica,
    multicaStore: multica.store,
  });

  bb.log.info(
    `assistant-mentions ${PLUGIN_VERSION} loaded (publicUrl=${currentPublicUrl || "<relative>"}, assistants=${currentAssistants.map((a) => a.id).join(",")})`,
  );
}
