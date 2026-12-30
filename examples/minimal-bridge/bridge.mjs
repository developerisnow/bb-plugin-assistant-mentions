#!/usr/bin/env node
// Minimal zero-dependency external assistant bridge for bb-plugin-assistant-mentions.
// Polls GET /claims -> reads GET /thread -> generates a reply -> posts POST /reply.

import { readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { assertLocalhostUrl, createCliAgentResponder, redactSecret } from "./agent-responder.mjs";
import { parseEnvFile } from "./service-helpers.mjs";

const API_PREFIX = "/api/v1/plugins/assistant-mentions/http";
const MAX_STORED_CLAIM_IDS = 500;
const MAX_STORED_FAILURES = 200;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 5_000;
const MAX_RETRY_DELAY_MS = 300_000;

function sanitizeFailure(e) {
  if (!e || typeof e !== "object") return null;
  return {
    threadId: typeof e.threadId === "string" ? e.threadId : "",
    createdAt: typeof e.createdAt === "string" ? e.createdAt : null,
    attempts: Number.isInteger(e.attempts) && e.attempts > 0 ? e.attempts : 0,
    exhausted: Boolean(e.exhausted),
    nextRetryAt: typeof e.nextRetryAt === "number" ? e.nextRetryAt : null,
    lastError: typeof e.lastError === "string" ? e.lastError : "",
    failedAt: typeof e.failedAt === "string" ? e.failedAt : null,
    pendingReplyText: typeof e.pendingReplyText === "string" && e.pendingReplyText ? e.pendingReplyText : null,
  };
}

export function loadState(stateFile) {
  if (!stateFile) return { since: null, handledIds: [], failures: {} };
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8"));
    const failures = {};
    if (raw.failures && typeof raw.failures === "object" && !Array.isArray(raw.failures)) {
      for (const [id, entry] of Object.entries(raw.failures)) {
        const clean = sanitizeFailure(entry);
        if (clean) failures[id] = clean;
      }
    }
    return {
      since: typeof raw.since === "string" ? raw.since : null,
      handledIds: Array.isArray(raw.handledIds) ? raw.handledIds.filter((x) => typeof x === "string") : [],
      failures,
    };
  } catch {
    return { since: null, handledIds: [], failures: {} };
  }
}

export function saveState(stateFile, state) {
  if (!stateFile) return;
  const failureEntries = Object.entries(state.failures ?? {});
  const trimmedFailures = Object.fromEntries(failureEntries.slice(-MAX_STORED_FAILURES));
  const trimmed = {
    since: state.since ?? null,
    handledIds: (state.handledIds ?? []).slice(-MAX_STORED_CLAIM_IDS),
    failures: trimmedFailures,
  };
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, stateFile);
}

export function loadPluginToken(config) {
  if (typeof config.token === "string" && config.token.trim()) return config.token.trim();
  if (config.tokenFile) return readFileSync(resolve(config.tokenFile), "utf8").trim();
  return "";
}

export async function defaultResponder({ claim, thread, messages }) {
  const latest = messages.at(-1);
  const count = messages.length;
  const title = thread?.title || claim.threadTitle || claim.threadId;
  const focus = (claim.snippet || latest?.text || "").replace(/@/g, "").replace(/\s+/g, " ").trim().slice(0, 140);
  return `Received mention \`${claim.matchedAlias}\` in "${title}" (claim ${claim.id}, ${count} recent message${count === 1 ? "" : "s"} read). Summary: "${focus}"`;
}

export function createWebhookResponder(webhookUrl, fetchImpl = fetch) {
  return async ({ claim, thread, messages }) => {
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim, thread, messages }),
    });
    if (!res.ok) throw new Error(`Bridge webhook returned HTTP ${res.status}`);
    const data = await res.json();
    const text = typeof data?.text === "string" ? data.text.trim() : "";
    if (!text) throw new Error("Bridge webhook response must include a non-empty string field 'text'");
    return text;
  };
}

function buildResponder(config, assistantId, fetchImpl) {
  if (config.respond) return config.respond;
  if (config.webhookUrl) return createWebhookResponder(config.webhookUrl, fetchImpl);
  const agent = String(config.agent ?? "").trim().toLowerCase();
  if (agent && agent !== "demo") {
    return createCliAgentResponder({
      agent, assistantId, binPath: config.agentBin, command: config.agentCmd,
      timeoutMs: config.agentTimeoutMs, spawnImpl: config.spawnImpl,
    });
  }
  return defaultResponder;
}

function computeNextSince(currentSince, maxSeenCreatedAt, failures) {
  let minRetryable = null;
  for (const f of Object.values(failures)) {
    if (!f.exhausted && f.createdAt && (!minRetryable || f.createdAt < minRetryable)) {
      minRetryable = f.createdAt;
    }
  }
  if (minRetryable) return currentSince && currentSince < minRetryable ? currentSince : minRetryable;
  if (maxSeenCreatedAt && (!currentSince || maxSeenCreatedAt > currentSince)) return maxSeenCreatedAt;
  return currentSince;
}

export function createBridge(config) {
  const baseUrl = assertLocalhostUrl(config.bbUrl ?? "http://127.0.0.1:38886", Boolean(config.allowRemote));
  const token = loadPluginToken(config);
  if (!token) throw new Error("BB_PLUGIN_TOKEN or BB_PLUGIN_TOKEN_FILE is required (run: bb plugin token assistant-mentions)");
  const assistantId = String(config.assistantId ?? "reviewer").trim().toLowerCase();
  const stateFile = config.stateFile ? resolve(config.stateFile) : null;
  const fetchImpl = config.fetchImpl ?? fetch;
  const rawLog = config.log ?? ((line) => console.log(line));
  const log = (line) => rawLog(redactSecret(line, token));
  const now = config.now ?? (() => Date.now());
  const maxAttempts = Math.min(10, Math.max(1, Number(config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS) || DEFAULT_MAX_ATTEMPTS));
  const retryBaseMs = Math.max(0, Number(config.retryBaseMs ?? DEFAULT_RETRY_BASE_MS));
  const respond = buildResponder(config, assistantId, fetchImpl);

  const state = loadState(stateFile);
  const handled = new Set(state.handledIds);

  async function api(path, options = {}) {
    const res = await fetchImpl(`${baseUrl}${API_PREFIX}${path}`, {
      ...options,
      headers: {
        "x-bb-plugin-token": token,
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(options.headers ?? {}),
      },
    });
    let payload = null;
    try { payload = await res.json(); } catch { payload = null; }
    if (!res.ok || !payload?.ok) {
      const detail = redactSecret(payload?.error || `HTTP ${res.status}`, token);
      throw new Error(`Plugin API ${options.method || "GET"} ${path} failed: ${detail}`);
    }
    return payload;
  }

  function recordFailure(claim, err, cachedReplyText) {
    const prev = state.failures[claim.id];
    const attempts = (prev?.attempts ?? 0) + 1;
    const exhausted = attempts >= maxAttempts;
    const delayMs = exhausted ? 0 : Math.min(MAX_RETRY_DELAY_MS, retryBaseMs * (3 ** (attempts - 1)));
    const nowMs = now();
    const msg = redactSecret(err instanceof Error ? err.message : String(err), token).slice(0, 300);
    state.failures[claim.id] = {
      threadId: claim.threadId,
      createdAt: claim.createdAt ?? prev?.createdAt ?? null,
      attempts,
      exhausted,
      nextRetryAt: exhausted ? null : nowMs + delayMs,
      lastError: msg,
      failedAt: new Date(nowMs).toISOString(),
      pendingReplyText: cachedReplyText || prev?.pendingReplyText || null,
    };
    saveState(stateFile, state);
    log(
      exhausted
        ? `[bridge] gave up claim=${claim.id} thread=${claim.threadId} attempts=${attempts}/${maxAttempts} error=${msg}`
        : `[bridge] retry scheduled claim=${claim.id} thread=${claim.threadId} attempt=${attempts}/${maxAttempts} in=${delayMs}ms error=${msg}`,
    );
    return state.failures[claim.id];
  }

  async function pollOnce() {
    const params = new URLSearchParams({ recipient: assistantId, limit: "50" });
    if (state.since) params.set("since", state.since);

    const claimsRes = await api(`/claims?${params.toString()}`);
    const processed = [];
    const failed = [];
    let maxSeenCreatedAt = state.since;

    for (const claim of claimsRes.claims ?? []) {
      if (claim.createdAt && (!maxSeenCreatedAt || claim.createdAt > maxSeenCreatedAt)) {
        maxSeenCreatedAt = claim.createdAt;
      }
      if (claim.repliedAt) {
        if (state.failures[claim.id]) { delete state.failures[claim.id]; saveState(stateFile, state); }
        if (!handled.has(claim.id)) { handled.add(claim.id); state.handledIds.push(claim.id); }
        continue;
      }
      if (handled.has(claim.id)) continue;

      const existingFailure = state.failures[claim.id];
      if (existingFailure?.exhausted) continue;
      if (existingFailure?.nextRetryAt && now() < existingFailure.nextRetryAt) continue;

      let replyText = existingFailure?.pendingReplyText || null;
      try {
        if (!replyText) {
          const threadRes = await api(`/thread?id=${encodeURIComponent(claim.threadId)}&limit=10`);
          const rawReply = String(
            await respond({ claim, thread: threadRes.thread, messages: threadRes.messages ?? [] }),
          ).trim();
          replyText = redactSecret(rawReply, token);
          if (!replyText) throw new Error("Assistant responder returned an empty reply");
          // Persist generated reply BEFORE POST /reply so a transient POST failure never re-invokes the paid CLI.
          state.failures[claim.id] = {
            threadId: claim.threadId,
            createdAt: claim.createdAt ?? existingFailure?.createdAt ?? null,
            attempts: existingFailure?.attempts ?? 0,
            exhausted: false,
            nextRetryAt: null,
            lastError: existingFailure?.lastError ?? "",
            failedAt: existingFailure?.failedAt ?? null,
            pendingReplyText: replyText,
          };
          saveState(stateFile, state);
        }

        const replyRes = await api("/reply", {
          method: "POST",
          body: JSON.stringify({ threadId: claim.threadId, assistant: assistantId, claimId: claim.id, text: replyText }),
        });

        delete state.failures[claim.id];
        handled.add(claim.id);
        state.handledIds.push(claim.id);
        saveState(stateFile, state);
        processed.push({ claimId: claim.id, threadId: claim.threadId, reply: replyRes });
        log(`[bridge] replied claim=${claim.id} thread=${claim.threadId} delivery=${replyRes.delivery} seq=${replyRes.messageSequence ?? "queued"}`);
      } catch (err) {
        failed.push({ claimId: claim.id, ...recordFailure(claim, err, replyText) });
      }
    }

    const nextSince = computeNextSince(state.since, maxSeenCreatedAt, state.failures);
    if (nextSince !== state.since) {
      state.since = nextSince;
      saveState(stateFile, state);
    }
    return { checked: (claimsRes.claims ?? []).length, processed, failed };
  }

  return { api, pollOnce, state };
}

async function main() {
  if (process.env.BRIDGE_ENV_FILE) {
    for (const [k, v] of Object.entries(parseEnvFile(resolve(process.env.BRIDGE_ENV_FILE)))) {
      if (!(k in process.env)) process.env[k] = v;
    }
  }
  const once = process.argv.includes("--once") || process.env.BRIDGE_ONCE === "1";
  const intervalMs = Math.max(500, Number(process.env.POLL_INTERVAL_MS ?? "2000") || 2000);
  const assistantId = process.env.ASSISTANT_ID || "reviewer";
  const agent = process.env.BRIDGE_AGENT || "demo";
  const bridge = createBridge({
    bbUrl: process.env.BB_URL || "http://127.0.0.1:38886",
    token: process.env.BB_PLUGIN_TOKEN || "", tokenFile: process.env.BB_PLUGIN_TOKEN_FILE || "",
    assistantId, agent,
    agentBin: process.env.BRIDGE_AGENT_BIN || "", agentCmd: process.env.BRIDGE_AGENT_CMD || "",
    agentTimeoutMs: process.env.BRIDGE_AGENT_TIMEOUT_MS,
    maxAttempts: process.env.BRIDGE_MAX_ATTEMPTS, retryBaseMs: process.env.BRIDGE_RETRY_BASE_MS,
    allowRemote: process.env.BRIDGE_ALLOW_REMOTE === "1",
    stateFile: process.env.STATE_FILE ?? ".bridge-state.json",
    webhookUrl: process.env.BRIDGE_WEBHOOK_URL || "",
  });

  const health = await bridge.api("/health");
  console.log(`[bridge] connected plugin=${health.pluginId}@${health.version} assistant=${assistantId} agent=${agent} claims=${health.claimsCount}`);
  if (once) { await bridge.pollOnce(); return; }

  let stopped = false;
  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  while (!stopped) {
    try { await bridge.pollOnce(); } catch (err) { console.error(`[bridge] poll error: ${err instanceof Error ? err.message : String(err)}`); }
    if (!stopped) await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
})();
if (isDirectRun) {
  main().catch((err) => { console.error(`[bridge] fatal: ${err instanceof Error ? err.message : String(err)}`); process.exitCode = 1; });
}
