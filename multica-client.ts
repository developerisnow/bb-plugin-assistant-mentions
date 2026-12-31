// Broker/file/env Multica token resolver (in-memory only) and reply-only Multica REST API client.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseMulticaTokenSource, UUID_RE } from "./multica-types.ts";

const REFETCH_COOLDOWN_MS = 60_000;

export function redactToken(text: string, token: string | null | undefined): string {
  const s = String(text ?? "");
  const tok = String(token ?? "").trim();
  if (!tok || tok.length < 6) return s;
  return s.split(tok).join("[REDACTED_MULTICA_TOKEN]");
}

export function readTokenFromSecretBroker(opts: {
  itemName: string;
  brokerBin?: string;
  taskRef?: string;
  timeoutMs?: number;
  execFileImpl?: typeof execFile;
}): Promise<string> {
  const bin = (opts.brokerBin || join(homedir(), ".local/bin/secret-broker-mcp")).trim();
  const reqId = randomUUID();
  const payload = [
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "assistant-mentions", version: "0.7.0" } },
    }),
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "get_credential",
        arguments: {
          name: opts.itemName,
          field: "password",
          request_id: reqId,
          ...(opts.taskRef ? { task_ref: opts.taskRef } : {}),
        },
      },
    }),
  ].join("\n") + "\n";

  const exec = opts.execFileImpl ?? execFile;
  return new Promise((resolve, reject) => {
    const child = exec(bin, [], { timeout: opts.timeoutMs ?? 60_000, maxBuffer: 65_536 }, (err, stdout) => {
      if (err) {
        reject(new Error(`secret-broker read of '${opts.itemName}' failed (${reqId})`));
        return;
      }
      try {
        for (const line of String(stdout).split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { id?: number; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
          if (msg.id !== 2) continue;
          if (msg.result?.isError) throw new Error("broker returned error");
          const inner = JSON.parse(msg.result?.content?.[0]?.text ?? "{}") as { request_id?: string; field?: string; value?: string };
          if (inner.request_id !== reqId || inner.field !== "password" || typeof inner.value !== "string" || !inner.value.trim()) {
            throw new Error("unexpected broker response");
          }
          resolve(inner.value.trim());
          return;
        }
        reject(new Error(`secret-broker returned no credential response for '${opts.itemName}' (${reqId})`));
      } catch {
        reject(new Error(`secret-broker parse failed for '${opts.itemName}' (${reqId})`));
      }
    });
    child.stdin?.end(payload);
  });
}

export function readPrivateTokenFile(filePath: string): string {
  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error("Multica token file must be a regular non-symlink file");
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error("Multica token file must have 0600 permissions (no group/other access)");
  }
  const val = readFileSync(filePath, "utf8").trim();
  if (!val) throw new Error("Multica token file is empty");
  return val;
}

export function createMulticaTokenResolver(opts: {
  getSource: () => string;
  getBrokerBin?: () => string;
  getTaskRef?: () => string;
  env?: NodeJS.ProcessEnv;
  readBroker?: typeof readTokenFromSecretBroker;
}) {
  let cachedSource = "";
  let cachedToken: string | null = null;
  let lastFetchAt = 0;

  async function resolve(options: { forceRefresh?: boolean } = {}): Promise<string> {
    const raw = String(opts.getSource() ?? "").trim();
    const parsed = parseMulticaTokenSource(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    if (parsed.source.kind === "none") {
      throw new Error("multicaTokenSource is not configured (use broker:<item>, file:/path, or env:VAR)");
    }
    const now = Date.now();
    if (cachedToken && cachedSource === raw && !options.forceRefresh) {
      return cachedToken;
    }
    if (options.forceRefresh && now - lastFetchAt < REFETCH_COOLDOWN_MS && cachedSource === raw) {
      throw new Error("Multica token rejected (401/403); waiting for broker refresh cooldown");
    }

    let token = "";
    if (parsed.source.kind === "env") {
      token = String((opts.env ?? process.env)[parsed.source.envName] ?? "").trim();
      if (!token) throw new Error(`Environment variable '${parsed.source.envName}' is unset or empty`);
    } else if (parsed.source.kind === "file") {
      token = readPrivateTokenFile(parsed.source.path);
    } else {
      const reader = opts.readBroker ?? readTokenFromSecretBroker;
      token = await reader({
        itemName: parsed.source.item,
        brokerBin: opts.getBrokerBin?.(),
        taskRef: opts.getTaskRef?.(),
      });
    }
    cachedSource = raw;
    cachedToken = token;
    lastFetchAt = now;
    return token;
  }

  function invalidate(): void {
    cachedToken = null;
  }

  function peekCached(): string | null {
    return cachedToken;
  }

  return { resolve, invalidate, peekCached };
}

export interface MulticaCommentItem {
  id: string;
  issue_id?: string;
  parent_id?: string | null;
  author_type?: string;
  author_id?: string;
  content?: string;
  created_at?: string;
  deleted_at?: string | null;
}

export type MulticaReplyMatch =
  | { kind: "reply"; id: string; parentId: string; content: string; createdAt: string }
  | { kind: "unlinked"; id: string; createdAt: string };

export function findAgentReplyAfter(p: {
  comments: readonly MulticaCommentItem[];
  afterCommentId: string;
  threadRootId?: string | null;
  afterCreatedAt: string | null;
  expectedAgentUuid: string;
}): MulticaReplyMatch | null {
  const reqId = String(p.afterCommentId ?? "").trim().toLowerCase();
  if (!reqId) return null;
  const rootId = String(p.threadRootId ?? "").trim().toLowerCase();
  const targetAgent = p.expectedAgentUuid.toLowerCase();
  const afterMs = p.afterCreatedAt ? Date.parse(p.afterCreatedAt) : NaN;
  const sorted = [...p.comments].sort((a, b) => {
    const cmp = String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
    return cmp !== 0 ? cmp : String(a.id ?? "").localeCompare(String(b.id ?? ""));
  });

  // Pass 1: strict direct reply whose parent_id equals this request comment's id.
  // Never mis-attributes foreign replies (different parent_id) and always wins over unlinked comments.
  for (const c of sorted) {
    if (!c || c.deleted_at) continue;
    const content = typeof c.content === "string" ? c.content : "";
    if (!content.trim() || content.includes("<!-- getbb-dispatch:")) continue;
    if (String(c.author_type ?? "").toLowerCase() !== "agent") continue;
    if (String(c.author_id ?? "").toLowerCase() !== targetAgent) continue;
    const parentId = String(c.parent_id ?? "").trim().toLowerCase();
    if (parentId === reqId) {
      return {
        kind: "reply",
        id: c.id,
        parentId,
        content: content.trim(),
        createdAt: c.created_at || new Date().toISOString(),
      };
    }
  }

  // Pass 2: detect an unlinked reply posted directly to the thread root (or without parent_id)
  // strictly after our outbound request. Foreign replies to other comments are ignored completely.
  let seenOutbound = false;
  for (const c of sorted) {
    if (!c || c.deleted_at) continue;
    if (String(c.id ?? "").trim().toLowerCase() === reqId) {
      seenOutbound = true;
      continue;
    }
    const content = typeof c.content === "string" ? c.content : "";
    if (!content.trim() || content.includes("<!-- getbb-dispatch:")) continue;
    if (String(c.author_type ?? "").toLowerCase() !== "agent") continue;
    if (String(c.author_id ?? "").toLowerCase() !== targetAgent) continue;

    const cMs = c.created_at ? Date.parse(c.created_at) : NaN;
    const isAfter = seenOutbound || (Number.isFinite(afterMs) && Number.isFinite(cMs) && cMs > afterMs);
    if (!isAfter) continue;

    const parentId = String(c.parent_id ?? "").trim().toLowerCase();
    if (!parentId || (rootId && parentId === rootId)) {
      return {
        kind: "unlinked",
        id: c.id,
        createdAt: c.created_at || new Date().toISOString(),
      };
    }
  }
  return null;
}

export function createMulticaApiClient(opts: {
  getApiUrl: () => string;
  getWorkspaceId: () => string;
  resolveToken: (o?: { forceRefresh?: boolean }) => Promise<string>;
  fetchImpl?: typeof fetch;
}) {
  const fetchFn = opts.fetchImpl ?? fetch;

  async function request<T>(method: string, path: string, body?: unknown, allowRefresh = true): Promise<T> {
    const apiUrl = String(opts.getApiUrl() ?? "").trim().replace(/\/+$/, "");
    const workspaceId = String(opts.getWorkspaceId() ?? "").trim();
    if (!apiUrl || !/^https?:\/\//i.test(apiUrl)) throw new Error("multicaApiUrl must be a valid http(s) URL");
    if (!UUID_RE.test(workspaceId)) throw new Error("multicaWorkspaceId must be a valid UUID");

    const token = await opts.resolveToken();
    const res = await fetchFn(`${apiUrl}${path}`, {
      method,
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Workspace-ID": workspaceId,
        Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

    if ((res.status === 401 || res.status === 403) && allowRefresh) {
      try {
        await opts.resolveToken({ forceRefresh: true });
        return await request<T>(method, path, body, false);
      } catch {
        // Fall through to structured auth error below without leaking token
      }
    }
    if (!res.ok) {
      const txt = redactToken((await res.text().catch(() => "")).slice(0, 200), token);
      const err = new Error(`Multica API ${method} ${path} failed with HTTP ${res.status}${txt ? `: ${txt}` : ""}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }
    return (await res.json()) as T;
  }

  async function postReplyComment(p: {
    issueId: string;
    parentCommentId: string;
    content: string;
  }): Promise<{ id: string; issueId: string; parentId: string; createdAt: string }> {
    if (!UUID_RE.test(p.issueId)) throw new Error("Invalid Multica issueId UUID");
    if (!UUID_RE.test(p.parentCommentId)) {
      throw new Error("Refusing to post root comment: parentCommentId must be an existing thread UUID");
    }
    const saved = await request<MulticaCommentItem>("POST", `/api/issues/${encodeURIComponent(p.issueId)}/comments`, {
      content: p.content,
      parent_id: p.parentCommentId,
    });
    if (!saved?.id || !UUID_RE.test(saved.id)) {
      throw new Error("Multica API returned an invalid comment response");
    }
    return {
      id: saved.id,
      issueId: saved.issue_id || p.issueId,
      parentId: saved.parent_id || p.parentCommentId,
      createdAt: saved.created_at || new Date().toISOString(),
    };
  }

  async function listThreadComments(p: { issueId: string; parentCommentId: string }): Promise<MulticaCommentItem[]> {
    const qs = new URLSearchParams({ thread: p.parentCommentId, tail: "50" });
    const raw = await request<MulticaCommentItem[] | { comments?: MulticaCommentItem[] }>(
      "GET",
      `/api/issues/${encodeURIComponent(p.issueId)}/comments?${qs.toString()}`,
    );
    return Array.isArray(raw) ? raw : Array.isArray(raw?.comments) ? raw.comments : [];
  }

  return { postReplyComment, listThreadComments };
}
