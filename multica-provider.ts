// Optional Multica mention provider, allowlisted binding/dispatch pipeline, direct worker, and bridge HTTP API.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createMulticaApiClient, createMulticaTokenResolver, findAgentReplyAfter, redactToken } from "./multica-client.ts";
import { createMulticaStore, MulticaAccessError, type MulticaDispatchDto } from "./multica-store.ts";
import {
  buildMulticaCommentUrl,
  extractMulticaMentions,
  formatForbiddenRouteNotice,
  formatGetbbReplyNotice,
  formatGetbbSentNotice,
  formatGetbbTimeoutNotice,
  formatGetbbUnlinkedReplyNotice,
  formatMulticaOutboundComment,
  formatTargetSelectionPrompt,
  UUID_RE,
  type MulticaConfig,
} from "./multica-types.ts";

export const DEFAULT_REPLY_WATCH_TTL_MS = 3 * 60 * 60_000;
const DIRECT_POLL_MS = 3_000;

export function registerMulticaProvider(opts: {
  bb: BbPluginApi;
  db: ReturnType<BbPluginApi["storage"]["database"]>;
  getConfig: () => MulticaConfig;
  fetchImpl?: typeof fetch;
  replyWatchTtlMs?: number;
  nowMs?: () => number;
}) {
  const { bb, db, getConfig } = opts;
  const replyWatchTtlMs = Math.max(1_000, Math.min(24 * 60 * 60_000, opts.replyWatchTtlMs ?? DEFAULT_REPLY_WATCH_TTL_MS));
  const nowMs = opts.nowMs ?? (() => Date.now());
  const store = createMulticaStore(db);

  const tokenResolver = createMulticaTokenResolver({
    getSource: () => getConfig().tokenSource,
    getBrokerBin: () => getConfig().brokerBin,
    getTaskRef: () => getConfig().brokerTaskRef,
  });

  const api = createMulticaApiClient({
    getApiUrl: () => getConfig().apiUrl,
    getWorkspaceId: () => getConfig().workspaceId,
    resolveToken: (o) => tokenResolver.resolve(o),
    fetchImpl: opts.fetchImpl,
  });

  async function postThreadNotice(threadId: string, text: string): Promise<number | null> {
    try {
      const sent = await bb.sdk.threads.send({
        threadId,
        input: [{ type: "text", text, mentions: [] }],
        mode: "queue-if-active",
        originPluginId: bb.pluginId,
      });
      return sent.delivery === "sent" && typeof sent.messageSequence === "number" ? sent.messageSequence : null;
    } catch (err) {
      bb.log.warn(`multica thread notice failed thread=${threadId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // 1. Composer @ mention provider for allowlisted Multica Agents (empty when disabled)
  bb.ui.registerMentionProvider({
    id: "multica-agent",
    label: getConfig().agentLabel,
    triggers: ["@"],
    search({ query, threadId }) {
      const cfg = getConfig();
      if (!cfg.enabled || cfg.agents.length === 0) return [];
      const q = query.trim().toLowerCase();
      const labelHit = Boolean(q) && (cfg.agentLabel.toLowerCase().includes(q) || "multica".includes(q));
      const bound = threadId ? store.getBinding(threadId) : null;
      const validBound = bound ? cfg.targets.find((t) => t.id === bound.target_id) : null;
      const autoTarget = !validBound && cfg.targets.length === 1 ? cfg.targets[0] : null;
      const routeHint = validBound
        ? `→ ${validBound.issueKey} · ${validBound.label}`
        : autoTarget
          ? `→ ${autoTarget.issueKey} · ${autoTarget.label}`
          : "Pick target via #flat-thread";

      return cfg.agents
        .filter((a) => !q || labelHit || a.id.includes(q) || a.name.toLowerCase().includes(q) || a.description.toLowerCase().includes(q) || a.aliases.some((x) => x.toLowerCase().includes(q)))
        .map((a) => ({
          id: a.id,
          title: a.name,
          subtitle: a.description ? `${a.description} (${routeHint})` : routeHint,
        }));
    },
    resolve(itemId) {
      const cfg = getConfig();
      if (!cfg.enabled) return { context: "Multica provider is disabled." };
      const found = cfg.agents.find((a) => a.id === itemId.toLowerCase());
      if (!found) return { context: `Multica agent (${itemId}) is not allowed or not configured.` };
      return {
        context: [
          `Multica agent mentioned: ${found.name} (id: ${found.id}).`,
          "The assistant-mentions plugin dispatches the user's message to the bound Multica thread and posts the external agent's reply back here as `[From: " + found.name + "]`.",
          "Do NOT perform this request yourself, do NOT claim it is done / reply \"готово\" / \"done\", and do NOT repeat the @mention handle.",
          "Reply with at most one short line (e.g. \"Передал, жду ответ.\" / \"Forwarded, waiting for reply.\") and wait for `[From: " + found.name + "]`.",
        ].join("\n"),
      };
    },
  });

  // 2. Composer @/# mention provider for allowlisted Multica Flats, Threads & Named Routes (empty when disabled)
  bb.ui.registerMentionProvider({
    id: "multica-target",
    label: getConfig().targetLabel,
    triggers: ["@", "#"],
    search({ query }) {
      const cfg = getConfig();
      if (!cfg.enabled || cfg.targets.length === 0) return [];
      const q = query.trim().toLowerCase();
      const labelHit = Boolean(q) && (cfg.targetLabel.toLowerCase().includes(q) || "multica".includes(q) || "flat".includes(q) || "route".includes(q));
      const agentById = new Map(cfg.agents.map((a) => [a.id.toLowerCase(), a]));
      return cfg.targets
        .filter((t) => {
          if (!q || labelHit) return true;
          const ag = t.defaultAgentId ? agentById.get(t.defaultAgentId.toLowerCase()) : undefined;
          return (
            t.id.includes(q) ||
            t.issueKey.toLowerCase().includes(q) ||
            t.label.toLowerCase().includes(q) ||
            t.description.toLowerCase().includes(q) ||
            (t.aliases ?? []).some((a) => a.toLowerCase().includes(q)) ||
            Boolean(ag && ag.name.toLowerCase().includes(q))
          );
        })
        .map((t) => {
          const ag = t.defaultAgentId ? agentById.get(t.defaultAgentId.toLowerCase()) : undefined;
          if (ag) {
            return {
              id: t.id,
              title: t.id,
              subtitle: `${t.issueKey} · ${t.label} → ${ag.name}`,
            };
          }
          return {
            id: t.id,
            title: `${t.issueKey} · ${t.label}`,
            subtitle: t.description || `Existing Multica thread (#${t.id})`,
          };
        });
    },
    resolve(itemId) {
      const cfg = getConfig();
      if (!cfg.enabled) return { context: "Multica provider is disabled." };
      const found = cfg.targets.find((t) => t.id === itemId.toLowerCase());
      if (!found) return { context: `Multica route (${itemId}) is not allowed in this workspace.` };
      const ag = found.defaultAgentId ? cfg.agents.find((a) => a.id === found.defaultAgentId) : null;
      return {
        context: ag
          ? [
              `Selected Multica route "${found.id}": ${found.issueKey} · ${found.label} → ${ag.name}.`,
              `The assistant-mentions plugin dispatches the user's message to Multica and posts the external agent's reply back here as \`[From: ${ag.name}]\`.`,
              `Do NOT execute this request yourself, do NOT claim it is done / say "готово" / "done", and do NOT repeat \`@${found.id}\` or \`@${ag.name}\`.`,
              `Reply with at most one short line ("Передал, жду ответ." / "Forwarded, waiting for reply.") and wait for \`[From: ${ag.name}]\`.`,
            ].join("\n")
          : `Selected Multica target: ${found.issueKey} · ${found.label} (#${found.id}). This flat/thread is remembered for this GetBB dialog. Wait for the external Multica agent's \`[From: ...]\` reply before claiming anything is done.`,
      };
    },
  });

  // 2b. Contribute concise agent instructions whenever Multica routing is enabled,
  // so GetBB models stay silent or post one short "waiting for reply" line instead of
  // answering on behalf of the Multica agent or claiming "готово"/"done" prematurely.
  if (typeof bb.agents?.contributeInstructions === "function") {
    bb.agents.contributeInstructions(() => {
      const cfg = getConfig();
      if (!cfg.enabled || (cfg.agents.length === 0 && cfg.targets.length === 0)) return null;
      const routes = cfg.targets.map((t) => `@${t.id}`).join(", ");
      const agents = cfg.agents.map((a) => `@${a.name}`).join(", ");
      return [
        "## Multica External Agent Handoff Rule (assistant-mentions)",
        `When a human user's message is addressed to an external Multica route (${routes || "none"}) or Multica agent (${agents || "none"}), the \`assistant-mentions\` plugin dispatches that request to Multica and delivers the agent's real answer back into this thread as \`[From: <Agent>]\`.`,
        "1. Do NOT execute that external Multica request yourself and do NOT reply \"готово\" / \"done\" before `[From: <Agent>]` arrives.",
        "2. Reply with at most ONE short line (e.g. \"Передал, жду ответ.\" / \"Forwarded, waiting for reply.\") — or stay minimal — and wait for `[From: <Agent>]`.",
        "3. Never re-mention `@route` or `@agent` handles in your reply; only the external agent's `[From: <Agent>]` message completes the task.",
      ].join("\n");
    });
  }

  async function dispatchOneDirect(d: MulticaDispatchDto): Promise<void> {
    const cfg = getConfig();
    if (!cfg.enabled || cfg.mode !== "direct") return;
    if (!d.issueId || !d.issueKey || !d.parentCommentId || !UUID_RE.test(d.parentCommentId)) {
      store.markFailed(d.id, "Missing or invalid Multica target thread root UUID");
      return;
    }
    const agent = cfg.agents.find((a) => a.id === d.agentSpecId);
    const target = cfg.targets.find((t) => t.id === d.targetId);
    if (!agent || !target) {
      store.markFailed(d.id, "Access denied: agent or target is no longer in the workspace allowlist");
      return;
    }
    try {
      const content = formatMulticaOutboundComment({
        agent,
        authorKind: d.authorKind,
        projectName: d.projectName,
        threadTitle: d.threadTitle,
        permalink: d.permalink,
        text: d.requestText,
        dispatchId: d.id,
      });
      const saved = await api.postReplyComment({ issueId: target.issueId, parentCommentId: target.parentCommentId, content });
      const commentUrl = buildMulticaCommentUrl({
        webUrl: cfg.webUrl || cfg.apiUrl,
        workspaceSlug: cfg.workspaceSlug,
        issueKey: target.issueKey,
        commentId: saved.id,
      });
      const marked = store.markSent({ dispatchId: d.id, multicaCommentId: saved.id, multicaCommentUrl: commentUrl });
      if (marked.changed) {
        const noticeSeq = await postThreadNotice(
          d.threadId,
          formatGetbbSentNotice({ agentName: agent.name, issueKey: target.issueKey, commentUrl }),
        );
        if (noticeSeq !== null) {
          db.prepare("UPDATE multica_dispatches SET sent_notice_seq = ? WHERE id = ?").run(noticeSeq, d.id);
        }
        bb.log.info(`multica sent dispatch=${d.id} comment=${saved.id} agent=${agent.name} issue=${target.issueKey}`);
      }
    } catch (err) {
      const msg = redactToken(err instanceof Error ? err.message : String(err), tokenResolver.peekCached());
      store.markFailed(d.id, msg);
      bb.log.warn(`multica dispatch failed id=${d.id}: ${msg}`);
    }
  }

  async function pollOneReplyDirect(d: MulticaDispatchDto): Promise<void> {
    const cfg = getConfig();
    if (!cfg.enabled || cfg.mode !== "direct" || !d.issueId || !d.parentCommentId || !d.multicaCommentId) return;
    try {
      const comments = await api.listThreadComments({ issueId: d.issueId, parentCommentId: d.parentCommentId });
      const match = findAgentReplyAfter({
        comments,
        afterCommentId: d.multicaCommentId,
        threadRootId: d.parentCommentId,
        afterCreatedAt: d.sentAt,
        expectedAgentUuid: d.agentUuid,
      });
      if (match && match.kind === "reply") {
        const replyUrl = buildMulticaCommentUrl({
          webUrl: cfg.webUrl || cfg.apiUrl,
          workspaceSlug: cfg.workspaceSlug,
          issueKey: d.issueKey || d.issueId,
          commentId: match.id,
        });
        const marked = store.markReplied({ dispatchId: d.id, replyCommentId: match.id, replyCommentUrl: replyUrl });
        if (marked.changed) {
          const seq = await postThreadNotice(
            d.threadId,
            formatGetbbReplyNotice({ agentName: d.agentName, text: match.content, replyUrl }),
          );
          if (seq !== null) {
            db.prepare("UPDATE multica_dispatches SET reply_seq = ? WHERE id = ?").run(seq, d.id);
          }
          bb.log.info(`multica reply delivered dispatch=${d.id} reply=${match.id} thread=${d.threadId}`);
        }
        return;
      }

      const elapsedMs = d.sentAt ? nowMs() - Date.parse(d.sentAt) : 0;
      if (Number.isFinite(elapsedMs) && elapsedMs >= replyWatchTtlMs) {
        const marked = store.markTimedOut({ dispatchId: d.id });
        if (marked.changed) {
          const threadUrl = buildMulticaCommentUrl({
            webUrl: cfg.webUrl || cfg.apiUrl,
            workspaceSlug: cfg.workspaceSlug,
            issueKey: d.issueKey || d.issueId,
            commentId: d.parentCommentId,
          });
          const seq = await postThreadNotice(
            d.threadId,
            formatGetbbTimeoutNotice({
              agentName: d.agentName,
              issueKey: d.issueKey || "Multica",
              threadUrl,
              waitHours: replyWatchTtlMs / 3_600_000,
            }),
          );
          if (seq !== null) {
            db.prepare("UPDATE multica_dispatches SET timeout_notice_seq = ? WHERE id = ?").run(seq, d.id);
          }
          bb.log.info(`multica wait timeout notice posted dispatch=${d.id} thread=${d.threadId}`);
        }
        return;
      }

      if (match && match.kind === "unlinked") {
        const marked = store.markUnlinkedNoticed({ dispatchId: d.id, unlinkedCommentId: match.id });
        if (marked.changed) {
          const threadUrl = buildMulticaCommentUrl({
            webUrl: cfg.webUrl || cfg.apiUrl,
            workspaceSlug: cfg.workspaceSlug,
            issueKey: d.issueKey || d.issueId,
            commentId: d.parentCommentId,
          });
          const seq = await postThreadNotice(
            d.threadId,
            formatGetbbUnlinkedReplyNotice({
              agentName: d.agentName,
              issueKey: d.issueKey || "Multica",
              threadUrl,
            }),
          );
          if (seq !== null) {
            db.prepare("UPDATE multica_dispatches SET unlinked_notice_seq = ? WHERE id = ?").run(seq, d.id);
          }
          bb.log.info(`multica unlinked reply hint posted dispatch=${d.id} comment=${match.id} thread=${d.threadId}`);
        }
      }
    } catch (err) {
      const msg = redactToken(err instanceof Error ? err.message : String(err), tokenResolver.peekCached());
      bb.log.warn(`multica reply poll error dispatch=${d.id}: ${msg}`);
    }
  }

  async function runDirectTick(): Promise<void> {
    const cfg = getConfig();
    if (!cfg.enabled || cfg.mode !== "direct") return;
    for (const d of store.listDispatches({ status: "pending", limit: 20 })) {
      await dispatchOneDirect(d);
    }
    for (const d of store.listDispatches({ status: "sent", limit: 20 })) {
      await pollOneReplyDirect(d);
    }
  }

  bb.background.service("multica-dispatch-worker", {
    async start(signal) {
      while (!signal.aborted) {
        await runDirectTick();
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, DIRECT_POLL_MS);
          t.unref?.();
          signal.addEventListener("abort", () => {
            clearTimeout(t);
            resolve();
          }, { once: true });
        });
      }
    },
  });

  // 3. Called from server.ts message.dispatch hook ONLY.
  // Hard invariant: ONLY direct human user messages (message.dispatch, authorKind === "user",
  // no senderThreadId, no originPluginId) may trigger Multica dispatches or route refusals.
  // Model replies (thread.idle), quotes (> ...), code blocks, plugin notices, and agent echoes
  // NEVER dispatch to Multica.
  function captureFromMessage(p: {
    text: string;
    blocks?: readonly unknown[];
    sourceKind: "thread.idle" | "message.dispatch";
    dedupePrefix: string;
    authorKind: string;
    senderThreadId?: string | null;
    originPluginId?: string | null;
    projectId: string;
    projectName: string;
    threadId: string;
    threadTitle: string;
    permalink: string;
  }): number {
    const cfg = getConfig();
    if (!cfg.enabled) return 0;

    // Strict human-only admission gate: model replies, echoes, agent-to-agent, and plugin notices never invoke Multica.
    if (p.sourceKind !== "message.dispatch" || p.authorKind !== "user" || p.senderThreadId || p.originPluginId) {
      return 0;
    }

    const extracted = extractMulticaMentions({ text: p.text, blocks: p.blocks }, cfg.agents, cfg.targets);
    if (extracted.suppressed) return 0;

    const rawDenied = [...extracted.forbiddenAgentRefs, ...extracted.forbiddenTargetRefs];
    const seenDenied = new Set<string>();
    const uniqueDenied = rawDenied.filter((r) => {
      const k = r.toLowerCase();
      if (seenDenied.has(k)) return false;
      seenDenied.add(k);
      return true;
    });
    if (uniqueDenied.length > 0) {
      bb.log.warn(`multica access denied thread=${p.threadId} refs=${uniqueDenied.join(", ")}`);
      void postThreadNotice(p.threadId, formatForbiddenRouteNotice({ forbiddenRefs: uniqueDenied, allowedTargets: cfg.targets }));
      return 0;
    }

    // Target-only reply binds an awaiting thread without requiring a second @agent mention
    if (extracted.agents.length === 0 && extracted.target && store.hasAwaitingTarget(p.threadId)) {
      const { promoted } = store.bindThread({
        threadId: p.threadId,
        targetId: extracted.target.target.id,
        allowedTargets: cfg.targets,
      });
      if (promoted.length > 0 && cfg.mode === "direct") {
        void runDirectTick();
      }
      return promoted.length;
    }

    if (extracted.agents.length === 0) return 0;

    let createdCount = 0;
    let promptedSelection = false;
    for (const match of extracted.agents) {
      try {
        const res = store.enqueueDispatch({
          dedupeKey: `mc:${p.dedupePrefix}:${match.agent.id}`,
          threadId: p.threadId,
          projectId: p.projectId,
          projectName: p.projectName,
          threadTitle: p.threadTitle,
          permalink: p.permalink,
          authorKind: p.authorKind,
          agent: match.agent,
          explicitTarget: extracted.target?.target ?? null,
          requestText: p.text,
          allowedAgents: cfg.agents,
          allowedTargets: cfg.targets,
        });
        if (res.created) createdCount++;
        if (res.needsTargetSelection && !promptedSelection) {
          promptedSelection = true;
          void postThreadNotice(p.threadId, formatTargetSelectionPrompt(cfg.targets));
        }
      } catch (err) {
        if (err instanceof MulticaAccessError) {
          bb.log.warn(`multica access error thread=${p.threadId}: ${err.message}`);
          void postThreadNotice(p.threadId, `[From: Multica] Access denied: ${err.message}. [no-ping]`);
        } else {
          bb.log.error(`multica capture error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    if (createdCount > 0 && cfg.mode === "direct") {
      void runDirectTick();
    }
    return createdCount;
  }

  // 4. Token-authenticated HTTP endpoints for bridge mode & inspection
  bb.http.route("GET", "/multica/status", (c) => {
    const cfg = getConfig();
    return c.json({
      ok: true,
      enabled: cfg.enabled,
      mode: cfg.mode,
      agentsCount: cfg.agents.length,
      targetsCount: cfg.targets.length,
      dispatches: store.counts(),
    });
  }, { auth: "token" });

  bb.http.route("GET", "/multica/dispatches", (c) => {
    const status = c.req.query("status")?.trim() || "all";
    const threadId = c.req.query("threadId")?.trim() || undefined;
    const limit = Number(c.req.query("limit") ?? "50");
    return c.json({ ok: true, dispatches: store.listDispatches({ status, threadId, limit }) });
  }, { auth: "token" });

  const bindSchema = z.object({ threadId: z.string().regex(/^thr_[a-z0-9]+$/i), targetId: z.string().min(1).max(32) }).strict();
  bb.http.route("POST", "/multica/bind", async (c) => {
    const cfg = getConfig();
    if (!cfg.enabled) return c.json({ ok: false, error: "multica provider is disabled" }, 403);
    const parsed = bindSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    try {
      const { binding, promoted } = store.bindThread({
        threadId: parsed.data.threadId,
        targetId: parsed.data.targetId,
        allowedTargets: cfg.targets,
      });
      if (promoted.length > 0 && cfg.mode === "direct") void runDirectTick();
      return c.json({ ok: true, binding, promotedCount: promoted.length });
    } catch (err) {
      if (err instanceof MulticaAccessError) return c.json({ ok: false, error: err.message, code: err.code }, 403);
      throw err;
    }
  }, { auth: "token" });

  const sentSchema = z.object({
    dispatchId: z.string().min(1).max(64),
    multicaCommentId: z.string().regex(UUID_RE),
    multicaCommentUrl: z.string().min(1).max(500),
  }).strict();
  bb.http.route("POST", "/multica/dispatches/sent", async (c) => {
    const parsed = sentSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    const existing = store.getDispatch(parsed.data.dispatchId);
    if (!existing) return c.json({ ok: false, error: "dispatch_not_found" }, 404);
    const res = store.markSent(parsed.data);
    let sentNoticeSeq: number | null = res.dispatch?.sentNoticeSeq ?? null;
    if (res.changed && res.dispatch) {
      sentNoticeSeq = await postThreadNotice(
        res.dispatch.threadId,
        formatGetbbSentNotice({
          agentName: res.dispatch.agentName,
          issueKey: res.dispatch.issueKey || "Multica",
          commentUrl: parsed.data.multicaCommentUrl,
        }),
      );
      if (sentNoticeSeq !== null) {
        db.prepare("UPDATE multica_dispatches SET sent_notice_seq = ? WHERE id = ?").run(sentNoticeSeq, res.dispatch.id);
      }
    }
    return c.json({ ok: true, duplicate: !res.changed, sentNoticeSeq, dispatch: store.getDispatch(parsed.data.dispatchId) });
  }, { auth: "token" });

  const replySchema = z.object({
    dispatchId: z.string().min(1).max(64),
    replyCommentId: z.string().regex(UUID_RE),
    replyCommentUrl: z.string().min(1).max(500),
    replyParentId: z.string().regex(UUID_RE).optional(),
    text: z.string().min(1).max(16_000),
  }).strict();
  bb.http.route("POST", "/multica/dispatches/reply", async (c) => {
    const parsed = replySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    const existing = store.getDispatch(parsed.data.dispatchId);
    if (!existing) return c.json({ ok: false, error: "dispatch_not_found" }, 404);
    if (
      parsed.data.replyParentId &&
      existing.multicaCommentId &&
      parsed.data.replyParentId.toLowerCase() !== existing.multicaCommentId.toLowerCase()
    ) {
      return c.json({ ok: false, error: "reply_parent_mismatch" }, 409);
    }
    const res = store.markReplied(parsed.data);
    let replySeq: number | null = res.dispatch?.replySeq ?? null;
    if (res.changed && res.dispatch) {
      replySeq = await postThreadNotice(
        res.dispatch.threadId,
        formatGetbbReplyNotice({
          agentName: res.dispatch.agentName,
          text: parsed.data.text,
          replyUrl: parsed.data.replyCommentUrl,
        }),
      );
      if (replySeq !== null) {
        db.prepare("UPDATE multica_dispatches SET reply_seq = ? WHERE id = ?").run(replySeq, res.dispatch.id);
      }
    }
    return c.json({ ok: true, duplicate: !res.changed, replySeq, dispatch: store.getDispatch(parsed.data.dispatchId) });
  }, { auth: "token" });

  const unlinkedSchema = z.object({
    dispatchId: z.string().min(1).max(64),
    unlinkedCommentId: z.string().regex(UUID_RE),
    threadUrl: z.string().min(1).max(500),
  }).strict();
  bb.http.route("POST", "/multica/dispatches/unlinked", async (c) => {
    const parsed = unlinkedSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    const existing = store.getDispatch(parsed.data.dispatchId);
    if (!existing) return c.json({ ok: false, error: "dispatch_not_found" }, 404);
    const res = store.markUnlinkedNoticed({
      dispatchId: parsed.data.dispatchId,
      unlinkedCommentId: parsed.data.unlinkedCommentId,
    });
    let unlinkedNoticeSeq: number | null = res.dispatch?.unlinkedNoticeSeq ?? null;
    if (res.changed && res.dispatch) {
      unlinkedNoticeSeq = await postThreadNotice(
        res.dispatch.threadId,
        formatGetbbUnlinkedReplyNotice({
          agentName: res.dispatch.agentName,
          issueKey: res.dispatch.issueKey || "Multica",
          threadUrl: parsed.data.threadUrl,
        }),
      );
      if (unlinkedNoticeSeq !== null) {
        db.prepare("UPDATE multica_dispatches SET unlinked_notice_seq = ? WHERE id = ?").run(unlinkedNoticeSeq, res.dispatch.id);
      }
    }
    return c.json({ ok: true, duplicate: !res.changed, unlinkedNoticeSeq, dispatch: store.getDispatch(parsed.data.dispatchId) });
  }, { auth: "token" });

  const timeoutSchema = z.object({
    dispatchId: z.string().min(1).max(64),
    threadUrl: z.string().min(1).max(500),
    waitHours: z.number().positive().max(24).optional(),
  }).strict();
  bb.http.route("POST", "/multica/dispatches/timeout", async (c) => {
    const parsed = timeoutSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    const existing = store.getDispatch(parsed.data.dispatchId);
    if (!existing) return c.json({ ok: false, error: "dispatch_not_found" }, 404);
    const res = store.markTimedOut({ dispatchId: parsed.data.dispatchId });
    let timeoutNoticeSeq: number | null = res.dispatch?.timeoutNoticeSeq ?? null;
    if (res.changed && res.dispatch) {
      timeoutNoticeSeq = await postThreadNotice(
        res.dispatch.threadId,
        formatGetbbTimeoutNotice({
          agentName: res.dispatch.agentName,
          issueKey: res.dispatch.issueKey || "Multica",
          threadUrl: parsed.data.threadUrl,
          waitHours: parsed.data.waitHours,
        }),
      );
      if (timeoutNoticeSeq !== null) {
        db.prepare("UPDATE multica_dispatches SET timeout_notice_seq = ? WHERE id = ?").run(timeoutNoticeSeq, res.dispatch.id);
      }
    }
    return c.json({ ok: true, duplicate: !res.changed, timeoutNoticeSeq, dispatch: store.getDispatch(parsed.data.dispatchId) });
  }, { auth: "token" });

  const failSchema = z.object({ dispatchId: z.string().min(1).max(64), error: z.string().min(1).max(500) }).strict();
  bb.http.route("POST", "/multica/dispatches/fail", async (c) => {
    const parsed = failSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ ok: false, error: parsed.error.issues[0]?.message || "invalid body" }, 400);
    const res = store.markFailed(parsed.data.dispatchId, parsed.data.error);
    if (!res.dispatch) return c.json({ ok: false, error: "dispatch_not_found" }, 404);
    return c.json({ ok: true, changed: res.changed, dispatch: res.dispatch });
  }, { auth: "token" });

  return { store, captureFromMessage, runDirectTick };
}
