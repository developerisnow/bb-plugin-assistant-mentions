#!/usr/bin/env node
// Minimal zero-dependency external assistant bridge for bb-plugin-assistant-mentions.
// Polls GET /claims -> reads GET /thread -> generates a reply -> posts POST /reply.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API_PREFIX = "/api/v1/plugins/assistant-mentions/http";
const MAX_STORED_CLAIM_IDS = 500;

export function loadState(stateFile) {
  if (!stateFile) return { since: null, handledIds: [] };
  try {
    const raw = JSON.parse(readFileSync(stateFile, "utf8"));
    return {
      since: typeof raw.since === "string" ? raw.since : null,
      handledIds: Array.isArray(raw.handledIds) ? raw.handledIds.filter((x) => typeof x === "string") : [],
    };
  } catch {
    return { since: null, handledIds: [] };
  }
}

export function saveState(stateFile, state) {
  if (!stateFile) return;
  const trimmed = {
    since: state.since ?? null,
    handledIds: state.handledIds.slice(-MAX_STORED_CLAIM_IDS),
  };
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(trimmed, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, stateFile);
}

export async function defaultResponder({ claim, thread, messages }) {
  const latest = messages.at(-1);
  const count = messages.length;
  const title = thread?.title || claim.threadTitle || claim.threadId;
  const focus = (claim.snippet || latest?.text || "")
    .replace(/@/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
  return (
    `Received mention \`${claim.matchedAlias}\` in "${title}" ` +
    `(claim ${claim.id}, ${count} recent message${count === 1 ? "" : "s"} read). ` +
    `Summary: "${focus}"`
  );
}

export function createWebhookResponder(webhookUrl, fetchImpl = fetch) {
  return async ({ claim, thread, messages }) => {
    const res = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim, thread, messages }),
    });
    if (!res.ok) {
      throw new Error(`Bridge webhook returned HTTP ${res.status}`);
    }
    const data = await res.json();
    const text = typeof data?.text === "string" ? data.text.trim() : "";
    if (!text) throw new Error("Bridge webhook response must include a non-empty string field 'text'");
    return text;
  };
}

export function createBridge(config) {
  const baseUrl = String(config.bbUrl ?? "http://127.0.0.1:38886").replace(/\/+$/, "");
  const token = String(config.token ?? "").trim();
  if (!token) throw new Error("BB_PLUGIN_TOKEN is required (run: bb plugin token assistant-mentions)");
  const assistantId = String(config.assistantId ?? "reviewer").trim().toLowerCase();
  const stateFile = config.stateFile ? resolve(config.stateFile) : null;
  const fetchImpl = config.fetchImpl ?? fetch;
  const log = config.log ?? ((line) => console.log(line));
  const respond =
    config.respond ??
    (config.webhookUrl ? createWebhookResponder(config.webhookUrl, fetchImpl) : defaultResponder);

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
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }
    if (!res.ok || !payload?.ok) {
      const detail = payload?.error || `HTTP ${res.status}`;
      throw new Error(`Plugin API ${options.method || "GET"} ${path} failed: ${detail}`);
    }
    return payload;
  }

  async function pollOnce() {
    const params = new URLSearchParams({ recipient: assistantId, limit: "50" });
    if (state.since) params.set("since", state.since);

    const claimsRes = await api(`/claims?${params.toString()}`);
    const processed = [];

    for (const claim of claimsRes.claims ?? []) {
      if (claim.createdAt && (!state.since || claim.createdAt > state.since)) {
        state.since = claim.createdAt;
      }
      if (claim.repliedAt || handled.has(claim.id)) continue;

      const threadRes = await api(`/thread?id=${encodeURIComponent(claim.threadId)}&limit=10`);
      const replyText = String(
        await respond({ claim, thread: threadRes.thread, messages: threadRes.messages ?? [] }),
      ).trim();
      if (!replyText) continue;

      const replyRes = await api("/reply", {
        method: "POST",
        body: JSON.stringify({
          threadId: claim.threadId,
          assistant: assistantId,
          claimId: claim.id,
          text: replyText,
        }),
      });

      handled.add(claim.id);
      state.handledIds.push(claim.id);
      saveState(stateFile, state);
      processed.push({ claimId: claim.id, threadId: claim.threadId, reply: replyRes });
      log(
        `[bridge] replied claim=${claim.id} thread=${claim.threadId} delivery=${replyRes.delivery} seq=${replyRes.messageSequence ?? "queued"}`,
      );
    }

    if (state.since) saveState(stateFile, state);
    return { checked: (claimsRes.claims ?? []).length, processed };
  }

  return { api, pollOnce, state };
}

async function main() {
  const once = process.argv.includes("--once") || process.env.BRIDGE_ONCE === "1";
  const intervalMs = Math.max(500, Number(process.env.POLL_INTERVAL_MS ?? "2000") || 2000);
  const bridge = createBridge({
    bbUrl: process.env.BB_URL || "http://127.0.0.1:38886",
    token: process.env.BB_PLUGIN_TOKEN || "",
    assistantId: process.env.ASSISTANT_ID || "reviewer",
    stateFile: process.env.STATE_FILE ?? ".bridge-state.json",
    webhookUrl: process.env.BRIDGE_WEBHOOK_URL || "",
  });

  const health = await bridge.api("/health");
  console.log(
    `[bridge] connected plugin=${health.pluginId}@${health.version} assistant=${process.env.ASSISTANT_ID || "reviewer"} claims=${health.claimsCount}`,
  );

  if (once) {
    await bridge.pollOnce();
    return;
  }

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  while (!stopped) {
    try {
      await bridge.pollOnce();
    } catch (err) {
      console.error(`[bridge] poll error: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!stopped) await new Promise((r) => setTimeout(r, intervalMs));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[bridge] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
