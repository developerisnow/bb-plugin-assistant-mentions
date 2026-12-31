#!/usr/bin/env node
// Broker-backed Multica bridge for bb-plugin-assistant-mentions (bridge mode).
// Keeps the Multica PAT exclusively on the secret-broker host (in-memory only; never on tenant GetBB hosts).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalhostUrl, redactSecret } from "./agent-responder.mjs";

const API_PREFIX = "/api/v1/plugins/assistant-mentions/http";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_REPLY_WAIT_TIMEOUT_MS = 3 * 60 * 60_000;

export function readBrokerSecret({ itemName, brokerBin, taskRef, timeoutMs = 60_000, execFileImpl = execFile }) {
  const bin = (brokerBin || join(homedir(), ".local/bin/secret-broker-mcp")).trim();
  const reqId = randomUUID();
  const payload = [
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "multica-bridge", version: "0.7.0" } } }),
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_credential", arguments: { name: itemName, field: "password", request_id: reqId, ...(taskRef ? { task_ref: taskRef } : {}) } } }),
  ].join("\n") + "\n";
  return new Promise((res, rej) => {
    const child = execFileImpl(bin, [], { timeout: timeoutMs, maxBuffer: 65_536 }, (err, stdout) => {
      if (err) return rej(new Error(`secret-broker read of '${itemName}' failed (${reqId})`));
      try {
        for (const line of String(stdout).split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id !== 2) continue;
          if (msg.result?.isError) throw new Error("broker error");
          const inner = JSON.parse(msg.result?.content?.[0]?.text ?? "{}");
          if (inner.request_id !== reqId || inner.field !== "password" || typeof inner.value !== "string" || !inner.value.trim()) {
            throw new Error("unexpected broker payload");
          }
          return res(inner.value.trim());
        }
        rej(new Error(`secret-broker returned no response for '${itemName}' (${reqId})`));
      } catch {
        rej(new Error(`secret-broker parse failed for '${itemName}' (${reqId})`));
      }
    });
    child.stdin?.end(payload);
  });
}

export function createBrokerTokenLoader({ source, brokerBin, taskRef, env = process.env, readBroker = readBrokerSecret }) {
  let cached = null;
  let lastAt = 0;
  return {
    peek: () => cached,
    async resolve(forceRefresh = false) {
      const s = String(source ?? "").trim();
      if (!s) throw new Error("MULTICA_TOKEN_SOURCE is required (broker:<item>, file:/abs/path, or env:VAR)");
      if (cached && !forceRefresh) return cached;
      if (forceRefresh && Date.now() - lastAt < 60_000) throw new Error("Multica token refresh throttled");
      if (s.startsWith("broker:")) {
        cached = await readBroker({ itemName: s.slice(7).trim(), brokerBin, taskRef });
      } else if (s.startsWith("file:")) {
        const p = s.slice(5).trim();
        const st = lstatSync(p);
        if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o077) !== 0) throw new Error("Token file must be a 0600 regular file");
        cached = readFileSync(p, "utf8").trim();
      } else if (s.startsWith("env:")) {
        cached = String(env[s.slice(4).trim()] ?? "").trim();
      } else {
        throw new Error("MULTICA_TOKEN_SOURCE must start with broker:, file:, or env:");
      }
      if (!cached) throw new Error("Resolved Multica token is empty");
      lastAt = Date.now();
      return cached;
    },
  };
}

export function buildOutboundBody(d) {
  const authorLabel = d.authorKind === "agent" ? "GetBB agent" : "GetBB user";
  return [
    `[@${d.agentName}](mention://agent/${d.agentUuid})`,
    "",
    String(d.requestText ?? "").trim().slice(0, 6_000),
    "",
    "---",
    `Source: ${authorLabel} · ${d.projectName} › ${d.threadTitle} · ${d.permalink}`,
    "Reply directly to this comment in this Multica thread (keep --parent on this comment); do not trigger GetBB mentions back. [no-ping]",
    `<!-- getbb-dispatch:${d.id} -->`,
  ].join("\n");
}

export function buildCommentUrl(webUrl, slug, issueKey, commentId) {
  const base = String(webUrl ?? "").trim().replace(/\/+$/, "");
  const cleanSlug = String(slug ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!base || !cleanSlug) return `${issueKey}#comment-${commentId}`;
  return `${base}/${encodeURIComponent(cleanSlug)}/issues/${encodeURIComponent(issueKey)}#comment-${encodeURIComponent(commentId)}`;
}

export function findAgentReply(comments, afterCommentId, afterCreatedAt, expectedAgentUuid, threadRootId = null) {
  const reqId = String(afterCommentId ?? "").trim().toLowerCase();
  if (!reqId) return null;
  const rootId = String(threadRootId ?? "").trim().toLowerCase();
  const target = String(expectedAgentUuid ?? "").toLowerCase();
  const afterMs = afterCreatedAt ? Date.parse(afterCreatedAt) : NaN;
  const sorted = [...(comments ?? [])].sort((a, b) => {
    const cmp = String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
    return cmp !== 0 ? cmp : String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });

  // Pass 1: strict direct reply whose parent_id equals this request comment's id.
  for (const c of sorted) {
    if (!c || c.deleted_at) continue;
    const content = typeof c.content === "string" ? c.content : "";
    if (!content.trim() || content.includes("<!-- getbb-dispatch:")) continue;
    if (String(c.author_type ?? "").toLowerCase() !== "agent") continue;
    if (String(c.author_id ?? "").toLowerCase() !== target) continue;
    const parentId = String(c.parent_id ?? "").trim().toLowerCase();
    if (parentId === reqId) {
      return { kind: "reply", id: c.id, parentId, content: content.trim(), createdAt: c.created_at || new Date().toISOString() };
    }
  }

  // Pass 2: unlinked reply directly on the thread root (or without parent_id) after our request.
  // Replies whose parent_id is some other comment UUID are ignored completely (never close waiting).
  let seen = false;
  for (const c of sorted) {
    if (!c || c.deleted_at) continue;
    if (String(c.id ?? "").trim().toLowerCase() === reqId) { seen = true; continue; }
    const content = typeof c.content === "string" ? c.content : "";
    if (!content.trim() || content.includes("<!-- getbb-dispatch:")) continue;
    if (String(c.author_type ?? "").toLowerCase() !== "agent") continue;
    if (String(c.author_id ?? "").toLowerCase() !== target) continue;
    const cMs = c.created_at ? Date.parse(c.created_at) : NaN;
    if (!seen && !(Number.isFinite(afterMs) && Number.isFinite(cMs) && cMs > afterMs)) continue;
    const parentId = String(c.parent_id ?? "").trim().toLowerCase();
    if (!parentId || (rootId && parentId === rootId)) {
      return { kind: "unlinked", id: c.id, createdAt: c.created_at || new Date().toISOString() };
    }
  }
  return null;
}

export function createMulticaBridge(config) {
  const bbUrl = assertLocalhostUrl(config.bbUrl, Boolean(config.allowRemoteBb));
  const bbToken = config.bbToken?.trim() || (config.bbTokenFile ? readFileSync(resolve(config.bbTokenFile), "utf8").trim() : "");
  if (!bbToken) throw new Error("Missing GetBB plugin token (BB_PLUGIN_TOKEN_FILE or BB_PLUGIN_TOKEN)");
  const multicaApiUrl = String(config.multicaApiUrl ?? "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(multicaApiUrl)) throw new Error("MULTICA_API_URL must be a valid http(s) URL");
  const multicaWorkspaceId = String(config.multicaWorkspaceId ?? "").trim();
  if (!UUID_RE.test(multicaWorkspaceId)) throw new Error("MULTICA_WORKSPACE_ID must be a valid UUID");

  const tokenLoader = config.tokenLoader ?? createBrokerTokenLoader({
    source: config.multicaTokenSource, brokerBin: config.brokerBin, taskRef: config.brokerTaskRef,
  });
  const fetchImpl = config.fetchImpl ?? fetch;
  const log = config.logger ?? console;
  const maxAttempts = Math.max(1, Math.min(10, Number(config.maxAttempts ?? 3) || 3));
  const replyWaitTimeoutMs = Math.max(
    1_000,
    Math.min(24 * 60 * 60_000, Number(config.replyWaitTimeoutMs ?? DEFAULT_REPLY_WAIT_TIMEOUT_MS) || DEFAULT_REPLY_WAIT_TIMEOUT_MS),
  );
  const nowMs = typeof config.nowMs === "function" ? config.nowMs : () => Date.now();
  const attempts = new Map();
  const unlinkedNotified = new Set();
  const timedOutNotified = new Set();

  async function bbJson(method, path, body) {
    const res = await fetchImpl(`${bbUrl}${API_PREFIX}${path}`, {
      method,
      headers: { "x-bb-plugin-token": bbToken, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`GetBB ${method} ${path} HTTP ${res.status}: ${redactSecret(text.slice(0, 200), bbToken)}`);
    return JSON.parse(text);
  }

  async function mcJson(method, path, body, allowRefresh = true) {
    const tok = await tokenLoader.resolve(false);
    const res = await fetchImpl(`${multicaApiUrl}${path}`, {
      method, redirect: "error",
      headers: {
        Authorization: `Bearer ${tok}`, "X-Workspace-ID": multicaWorkspaceId, Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if ((res.status === 401 || res.status === 403) && allowRefresh) {
      await tokenLoader.resolve(true);
      return mcJson(method, path, body, false);
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`Multica ${method} ${path} HTTP ${res.status}: ${redactSecret(text.slice(0, 200), tok)}`);
    return JSON.parse(text);
  }

  async function pollOnce() {
    let sentCount = 0;
    let repliedCount = 0;
    let timedOutCount = 0;
    const pendingRes = await bbJson("GET", "/multica/dispatches?status=pending&limit=20");
    for (const d of pendingRes.dispatches ?? []) {
      const n = (attempts.get(d.id) ?? 0) + 1;
      if (n > maxAttempts) continue;
      attempts.set(d.id, n);
      try {
        if (!UUID_RE.test(String(d.issueId ?? "")) || !UUID_RE.test(String(d.parentCommentId ?? ""))) {
          await bbJson("POST", "/multica/dispatches/fail", { dispatchId: d.id, error: "Invalid issueId or missing parentCommentId UUID" });
          continue;
        }
        const saved = await mcJson("POST", `/api/issues/${encodeURIComponent(d.issueId)}/comments`, {
          content: buildOutboundBody(d),
          parent_id: d.parentCommentId,
        });
        const commentUrl = buildCommentUrl(config.multicaWebUrl || multicaApiUrl, config.multicaWorkspaceSlug, d.issueKey, saved.id);
        await bbJson("POST", "/multica/dispatches/sent", {
          dispatchId: d.id, multicaCommentId: saved.id, multicaCommentUrl: commentUrl,
        });
        attempts.delete(d.id);
        sentCount++;
        log.log(`[multica-bridge] sent dispatch=${d.id} comment=${saved.id} issue=${d.issueKey}`);
      } catch (err) {
        const msg = redactSecret(redactSecret(err instanceof Error ? err.message : String(err), bbToken), tokenLoader.peek());
        log.error(`[multica-bridge] dispatch=${d.id} attempt=${n}/${maxAttempts} error=${msg}`);
        if (n >= maxAttempts) {
          await bbJson("POST", "/multica/dispatches/fail", { dispatchId: d.id, error: msg }).catch(() => {});
        }
      }
    }

    const sentRes = await bbJson("GET", "/multica/dispatches?status=sent&limit=20");
    for (const d of sentRes.dispatches ?? []) {
      if (!d.issueId || !d.parentCommentId || !d.multicaCommentId) continue;
      if (timedOutNotified.has(d.id)) continue;
      try {
        const raw = await mcJson("GET", `/api/issues/${encodeURIComponent(d.issueId)}/comments?thread=${encodeURIComponent(d.parentCommentId)}&tail=50`);
        const comments = Array.isArray(raw) ? raw : Array.isArray(raw?.comments) ? raw.comments : [];
        const match = findAgentReply(comments, d.multicaCommentId, d.sentAt, d.agentUuid, d.parentCommentId);
        if (match && match.kind === "reply") {
          const replyUrl = buildCommentUrl(config.multicaWebUrl || multicaApiUrl, config.multicaWorkspaceSlug, d.issueKey, match.id);
          await bbJson("POST", "/multica/dispatches/reply", {
            dispatchId: d.id, replyCommentId: match.id, replyCommentUrl: replyUrl, replyParentId: match.parentId, text: match.content,
          });
          unlinkedNotified.delete(d.id);
          repliedCount++;
          log.log(`[multica-bridge] reply delivered dispatch=${d.id} reply=${match.id} thread=${d.threadId}`);
          continue;
        }

        const elapsedMs = d.sentAt ? nowMs() - Date.parse(d.sentAt) : 0;
        if (Number.isFinite(elapsedMs) && elapsedMs >= replyWaitTimeoutMs) {
          const threadUrl = buildCommentUrl(config.multicaWebUrl || multicaApiUrl, config.multicaWorkspaceSlug, d.issueKey, d.parentCommentId);
          const waitHours = Math.round((replyWaitTimeoutMs / 3_600_000) * 10) / 10;
          try {
            await bbJson("POST", "/multica/dispatches/timeout", {
              dispatchId: d.id, threadUrl, waitHours,
            });
            timedOutNotified.add(d.id);
            unlinkedNotified.delete(d.id);
            timedOutCount++;
            log.log(`[multica-bridge] wait timeout notice posted dispatch=${d.id} thread=${d.threadId}`);
          } catch (timeoutErr) {
            if (!String(timeoutErr?.message || "").includes("HTTP 404")) throw timeoutErr;
            timedOutNotified.add(d.id);
          }
          continue;
        }

        if (match && match.kind === "unlinked") {
          if (!d.unlinkedCommentId && !unlinkedNotified.has(d.id)) {
            const threadUrl = buildCommentUrl(config.multicaWebUrl || multicaApiUrl, config.multicaWorkspaceSlug, d.issueKey, d.parentCommentId);
            try {
              await bbJson("POST", "/multica/dispatches/unlinked", {
                dispatchId: d.id, unlinkedCommentId: match.id, threadUrl,
              });
              unlinkedNotified.add(d.id);
              log.log(`[multica-bridge] unlinked reply hint posted dispatch=${d.id} comment=${match.id} thread=${d.threadId}`);
            } catch (hintErr) {
              if (!String(hintErr?.message || "").includes("HTTP 404")) throw hintErr;
              unlinkedNotified.add(d.id);
            }
          }
        }
      } catch (err) {
        const msg = redactSecret(redactSecret(err instanceof Error ? err.message : String(err), bbToken), tokenLoader.peek());
        log.error(`[multica-bridge] reply poll dispatch=${d.id} error=${msg}`);
      }
    }
    return timedOutCount > 0 ? { sentCount, repliedCount, timedOutCount } : { sentCount, repliedCount };
  }

  return { pollOnce };
}

async function main() {
  const once = process.argv.includes("--once") || process.env.BRIDGE_ONCE === "1";
  const pollMs = Math.max(1000, Number(process.env.POLL_INTERVAL_MS || 3000) || 3000);
  const bridge = createMulticaBridge({
    bbUrl: process.env.BB_URL || "http://127.0.0.1:38886",
    bbToken: process.env.BB_PLUGIN_TOKEN,
    bbTokenFile: process.env.BB_PLUGIN_TOKEN_FILE,
    allowRemoteBb: process.env.BRIDGE_ALLOW_REMOTE === "1",
    multicaApiUrl: process.env.MULTICA_API_URL || "http://127.0.0.1:18531",
    multicaWebUrl: process.env.MULTICA_WEB_URL || "",
    multicaWorkspaceSlug: process.env.MULTICA_WORKSPACE_SLUG || "",
    multicaWorkspaceId: process.env.MULTICA_WORKSPACE_ID || "",
    multicaTokenSource: process.env.MULTICA_TOKEN_SOURCE || "",
    brokerBin: process.env.SECRET_BROKER_BIN || "",
    brokerTaskRef: process.env.SECRET_BROKER_TASK_REF || "",
    maxAttempts: process.env.BRIDGE_MAX_ATTEMPTS || 3,
    replyWaitTimeoutMs: process.env.BRIDGE_REPLY_WAIT_TIMEOUT_MS,
  });
  await bridge.pollOnce();
  if (once) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await bridge.pollOnce(); } finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); }, pollMs);
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => { clearInterval(timer); process.exit(0); });
  }
}

const isDirect = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirect) {
  main().catch((err) => { console.error(`[multica-bridge] fatal: ${err instanceof Error ? err.message : String(err)}`); process.exit(1); });
}
