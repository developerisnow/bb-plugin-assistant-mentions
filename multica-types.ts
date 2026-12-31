// Pure Multica allowlist validation, mention/target parsing, and anti-loop formatting.
import { stripNonMentionRegions } from "./parser.ts";

export interface MulticaAgentSpec {
  id: string;
  agentId: string;
  name: string;
  description: string;
  aliases: string[];
}

export interface MulticaTargetSpec {
  id: string;
  label: string;
  issueId: string;
  issueKey: string;
  parentCommentId: string;
  description: string;
  defaultAgentId?: string;
  aliases?: string[];
}

export interface MulticaConfig {
  enabled: boolean;
  mode: "direct" | "bridge";
  apiUrl: string;
  webUrl: string;
  workspaceSlug: string;
  workspaceId: string;
  tokenSource: string;
  brokerBin: string;
  brokerTaskRef: string;
  agentLabel: string;
  targetLabel: string;
  agents: MulticaAgentSpec[];
  targets: MulticaTargetSpec[];
}

export interface MulticaMentionExtraction {
  agents: Array<{ agent: MulticaAgentSpec; matchedAlias: string; via: "block" | "text" }>;
  target: { target: MulticaTargetSpec; via: "block" | "text" } | null;
  forbiddenAgentRefs: string[];
  forbiddenTargetRefs: string[];
  suppressed: boolean;
}

export const DEFAULT_MULTICA_AGENT_LABEL = "Multica Agents";
export const DEFAULT_MULTICA_TARGET_LABEL = "Multica Flats & Threads";
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9]{0,15}-\d{1,7}$/;
const LEFT_BLOCK_RE = /[\p{L}\p{N}_@.-]/u;
const RIGHT_BLOCK_RE = /[\p{L}\p{N}_-]/u;

export function parseMulticaAgentsJson(
  raw: string,
): { ok: true; agents: MulticaAgentSpec[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed) || parsed.length > 50) {
    return { ok: false, error: "multicaAgents must be a JSON array with 0..50 items" };
  }
  const seen = new Set<string>();
  const out: MulticaAgentSpec[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `multicaAgents[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!ID_RE.test(id)) return { ok: false, error: `multicaAgents[${i}].id must match ${ID_RE.source}` };
    if (seen.has(id)) return { ok: false, error: `duplicate Multica agent id '${id}'` };
    seen.add(id);
    const agentId = typeof rec.agentId === "string" ? rec.agentId.trim().toLowerCase() : "";
    if (!UUID_RE.test(agentId)) return { ok: false, error: `multicaAgents[${i}].agentId must be a valid UUID` };
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!name || name.length > 80) return { ok: false, error: `multicaAgents[${i}].name must be 1..80 chars` };
    const description = typeof rec.description === "string" ? rec.description.trim().slice(0, 160) : "";
    const rawAliases = Array.isArray(rec.aliases) && rec.aliases.length > 0 ? rec.aliases : [name];
    if (rawAliases.length > 20) return { ok: false, error: `multicaAgents[${i}].aliases max 20 items` };
    const aliases: string[] = [];
    const seenA = new Set<string>();
    for (const a of rawAliases) {
      if (typeof a !== "string") return { ok: false, error: `multicaAgents[${i}].aliases must be strings` };
      const cleaned = a.trim().replace(/^@+/, "").replace(/\s+/g, " ");
      if (!cleaned || cleaned.length > 64) return { ok: false, error: `multicaAgents[${i}].aliases entry invalid` };
      const k = cleaned.toLowerCase();
      if (!seenA.has(k)) {
        seenA.add(k);
        aliases.push(cleaned);
      }
    }
    out.push({ id, agentId, name, description, aliases });
  }
  return { ok: true, agents: out };
}

export function parseMulticaTargetsJson(
  raw: string,
): { ok: true; targets: MulticaTargetSpec[] } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed) || parsed.length > 50) {
    return { ok: false, error: "multicaTargets must be a JSON array with 0..50 items" };
  }
  const seen = new Set<string>();
  const out: MulticaTargetSpec[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, error: `multicaTargets[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!ID_RE.test(id)) return { ok: false, error: `multicaTargets[${i}].id must match ${ID_RE.source}` };
    if (seen.has(id)) return { ok: false, error: `duplicate Multica target id '${id}'` };
    seen.add(id);
    const label = typeof rec.label === "string" ? rec.label.trim() : "";
    if (!label || label.length > 100) return { ok: false, error: `multicaTargets[${i}].label must be 1..100 chars` };
    const issueId = typeof rec.issueId === "string" ? rec.issueId.trim().toLowerCase() : "";
    if (!UUID_RE.test(issueId)) return { ok: false, error: `multicaTargets[${i}].issueId must be a valid UUID` };
    const issueKey = typeof rec.issueKey === "string" ? rec.issueKey.trim().toUpperCase() : "";
    if (!ISSUE_KEY_RE.test(issueKey)) return { ok: false, error: `multicaTargets[${i}].issueKey must look like KEY-123` };
    const parentCommentId = typeof rec.parentCommentId === "string" ? rec.parentCommentId.trim().toLowerCase() : "";
    if (!UUID_RE.test(parentCommentId)) {
      return {
        ok: false,
        error: `multicaTargets[${i}].parentCommentId is required and must be a valid UUID (root comments are forbidden)`,
      };
    }
    const description = typeof rec.description === "string" ? rec.description.trim().slice(0, 160) : "";
    let defaultAgentId: string | undefined;
    if (rec.defaultAgentId !== undefined && rec.defaultAgentId !== null && rec.defaultAgentId !== "") {
      if (typeof rec.defaultAgentId !== "string" || !ID_RE.test(rec.defaultAgentId.trim().toLowerCase())) {
        return { ok: false, error: `multicaTargets[${i}].defaultAgentId must match ${ID_RE.source}` };
      }
      defaultAgentId = rec.defaultAgentId.trim().toLowerCase();
    }
    let aliases: string[] | undefined;
    if (rec.aliases !== undefined && rec.aliases !== null) {
      if (!Array.isArray(rec.aliases) || rec.aliases.length > 20) {
        return { ok: false, error: `multicaTargets[${i}].aliases must be an array (0..20 items)` };
      }
      aliases = [];
      const seenAlias = new Set<string>();
      for (const rawAlias of rec.aliases) {
        if (typeof rawAlias !== "string") return { ok: false, error: `multicaTargets[${i}].aliases must be strings` };
        const cleaned = rawAlias.trim().replace(/^[@#]+/, "").replace(/\s+/g, " ");
        if (!cleaned || cleaned.length > 64) return { ok: false, error: `multicaTargets[${i}].aliases entry invalid` };
        const key = cleaned.toLowerCase();
        if (!seenAlias.has(key)) {
          seenAlias.add(key);
          aliases.push(cleaned);
        }
      }
    }
    out.push({
      id, label, issueId, issueKey, parentCommentId, description,
      ...(defaultAgentId ? { defaultAgentId } : {}),
      ...(aliases && aliases.length > 0 ? { aliases } : {}),
    });
  }
  return { ok: true, targets: out };
}

export type ParsedTokenSource =
  | { kind: "none" }
  | { kind: "broker"; item: string }
  | { kind: "file"; path: string }
  | { kind: "env"; envName: string };

export function parseMulticaTokenSource(
  raw: string,
): { ok: true; source: ParsedTokenSource } | { ok: false; error: string } {
  const s = String(raw ?? "").trim();
  if (!s) return { ok: true, source: { kind: "none" } };
  if (s.startsWith("broker:")) {
    const item = s.slice("broker:".length).trim();
    if (!item || item.length > 200 || /[\r\n\0]/.test(item)) {
      return { ok: false, error: "broker:<item> must name a valid credential item" };
    }
    return { ok: true, source: { kind: "broker", item } };
  }
  if (s.startsWith("file:")) {
    const path = s.slice("file:".length).trim();
    if (!path.startsWith("/") || /[\r\n\0]/.test(path)) {
      return { ok: false, error: "file:<path> must be an absolute path to a 0600 token file" };
    }
    return { ok: true, source: { kind: "file", path } };
  }
  if (s.startsWith("env:")) {
    const envName = s.slice("env:".length).trim();
    if (!/^[A-Z_][A-Z0-9_]{1,63}$/.test(envName)) {
      return { ok: false, error: "env:<NAME> must be a valid uppercase environment variable name" };
    }
    return { ok: true, source: { kind: "env", envName } };
  }
  return {
    ok: false,
    error: "multicaTokenSource must use broker:<item>, file:/abs/path, or env:VAR_NAME (never paste raw tokens)",
  };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isMulticaEchoText(text: string): boolean {
  const source = stripNonMentionRegions(text).trimStart();
  if (!source) return true;
  if (/\[(?:no-ping|no-relay)\]/i.test(source)) return true;
  if (/^\[(?:from|reply|by):\s*[^\]]+\]/i.test(source)) return true;
  if (/^\[от\s+[^\]]+\]/iu.test(source)) return true;
  return false;
}

export function extractMulticaMentions(
  input: { text: string; blocks?: readonly unknown[] },
  allowedAgents: readonly MulticaAgentSpec[],
  allowedTargets: readonly MulticaTargetSpec[],
): MulticaMentionExtraction {
  const text = String(input.text ?? "");
  if (isMulticaEchoText(text)) {
    return { agents: [], target: null, forbiddenAgentRefs: [], forbiddenTargetRefs: [], suppressed: true };
  }

  const agentById = new Map(allowedAgents.map((a) => [a.id.toLowerCase(), a]));
  const targetById = new Map(allowedTargets.map((t) => [t.id.toLowerCase(), t]));
  const targetByKey = new Map<string, MulticaTargetSpec[]>();
  for (const t of allowedTargets) {
    const list = targetByKey.get(t.issueKey.toUpperCase()) ?? [];
    list.push(t);
    targetByKey.set(t.issueKey.toUpperCase(), list);
  }

  const agents: MulticaMentionExtraction["agents"] = [];
  const seenAgent = new Set<string>();
  let target: MulticaMentionExtraction["target"] = null;
  const forbiddenAgentRefs: string[] = [];
  const forbiddenTargetRefs: string[] = [];

  const visit = (node: unknown): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const c of node) visit(c);
      return;
    }
    const rec = node as Record<string, unknown>;
    const provider = rec.providerId ?? rec.mentionProviderId ?? rec.provider;
    const itemId = rec.itemId ?? rec.mentionItemId;
    if (typeof itemId === "string") {
      const norm = itemId.trim().toLowerCase();
      if (provider === "multica-agent" || (rec.kind === "plugin" && norm.startsWith("multica-agent:"))) {
        const key = norm.replace(/^multica-agent:/, "");
        const spec = agentById.get(key);
        if (spec) {
          if (!seenAgent.has(spec.id)) {
            seenAgent.add(spec.id);
            agents.push({ agent: spec, matchedAlias: `@${spec.aliases[0] ?? spec.name}`, via: "block" });
          }
        } else if (key) {
          forbiddenAgentRefs.push(key);
        }
      } else if (provider === "multica-target" || (rec.kind === "plugin" && norm.startsWith("multica-target:"))) {
        const key = norm.replace(/^multica-target:/, "");
        const spec = targetById.get(key);
        if (spec) {
          if (!target) target = { target: spec, via: "block" };
        } else if (key) {
          forbiddenTargetRefs.push(key);
        }
      }
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") visit(v);
    }
  };
  visit(input.blocks);

  const cleaned = stripNonMentionRegions(text);

  // Match allowlisted agent @aliases in plain text
  const agentCands: Array<{ alias: string; agent: MulticaAgentSpec; re: RegExp }> = [];
  for (const a of allowedAgents) {
    for (const alias of a.aliases) {
      agentCands.push({ alias, agent: a, re: new RegExp(`@${escapeRegex(alias).replace(/\\ /g, "\\s+")}`, "giu") });
    }
  }
  agentCands.sort((x, y) => y.alias.length - x.alias.length);
  for (const { alias, agent, re } of agentCands) {
    if (seenAgent.has(agent.id)) continue;
    for (const m of cleaned.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      const prev = start > 0 ? cleaned[start - 1] : "";
      const next = end < cleaned.length ? cleaned[end] : "";
      if (prev && LEFT_BLOCK_RE.test(prev)) continue;
      if (next && RIGHT_BLOCK_RE.test(next)) continue;
      seenAgent.add(agent.id);
      agents.push({ agent, matchedAlias: `@${alias}`, via: "text" });
      break;
    }
  }

  // Match named routes via @<routeAlias> (targets with defaultAgentId or explicit aliases)
  if (!target) {
    const routeCands: Array<{ alias: string; spec: MulticaTargetSpec; re: RegExp }> = [];
    for (const t of allowedTargets) {
      const names = t.aliases && t.aliases.length > 0 ? t.aliases : t.defaultAgentId ? [t.id] : [];
      for (const alias of names) {
        routeCands.push({ alias, spec: t, re: new RegExp(`@${escapeRegex(alias).replace(/\\ /g, "\\s+")}`, "giu") });
      }
    }
    routeCands.sort((x, y) => y.alias.length - x.alias.length);
    for (const { spec, re } of routeCands) {
      let hit = false;
      for (const m of cleaned.matchAll(re)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        const prev = start > 0 ? cleaned[start - 1] : "";
        const next = end < cleaned.length ? cleaned[end] : "";
        if (prev && LEFT_BLOCK_RE.test(prev)) continue;
        if (next && RIGHT_BLOCK_RE.test(next)) continue;
        target = { target: spec, via: "text" };
        hit = true;
        break;
      }
      if (hit) break;
    }
  }

  // Match explicit #targetId / #routeAlias / #ISSUE-KEY references in plain text
  if (!target) {
    for (const m of cleaned.matchAll(/(?:^|[\s(])#([a-zA-Z][a-zA-Z0-9_-]{1,31})\b/g)) {
      const raw = m[1];
      const byId = targetById.get(raw.toLowerCase());
      if (byId) {
        target = { target: byId, via: "text" };
        break;
      }
      const byAlias = allowedTargets.find((t) => (t.aliases ?? []).some((a) => a.toLowerCase() === raw.toLowerCase()));
      if (byAlias) {
        target = { target: byAlias, via: "text" };
        break;
      }
      const byKey = targetByKey.get(raw.toUpperCase());
      if (byKey && byKey.length === 1) {
        target = { target: byKey[0], via: "text" };
        break;
      }
      forbiddenTargetRefs.push(raw);
    }
  }

  // Detect unlisted @<prefix>-<unknown> when named routes share a common hyphenated namespace (e.g. route-*)
  if (!target && agents.length === 0) {
    const prefixes = new Set(
      allowedTargets
        .filter((t) => t.defaultAgentId && t.id.includes("-"))
        .map((t) => `${t.id.split("-")[0]}-`),
    );
    for (const prefix of prefixes) {
      const nsRe = new RegExp(`@(${escapeRegex(prefix)}[a-zA-Z0-9_-]{1,31})\\b`, "gi");
      for (const m of cleaned.matchAll(nsRe)) {
        const start = m.index ?? 0;
        const prev = start > 0 ? cleaned[start - 1] : "";
        if (prev && LEFT_BLOCK_RE.test(prev)) continue;
        const candidate = m[1];
        if (!targetById.has(candidate.toLowerCase()) && !agentById.has(candidate.toLowerCase())) {
          forbiddenTargetRefs.push(candidate);
        }
      }
    }
  }

  // If a named route with defaultAgentId was picked without an explicit @agent, resolve its default agent
  if (target && agents.length === 0 && target.target.defaultAgentId) {
    const defAgent = agentById.get(target.target.defaultAgentId.toLowerCase());
    if (defAgent) {
      agents.push({ agent: defAgent, matchedAlias: `@${target.target.id}`, via: target.via });
    } else {
      forbiddenAgentRefs.push(target.target.defaultAgentId);
    }
  }

  const dedupeRefs = (refs: string[]): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of refs) {
      const k = r.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(r);
    }
    return out;
  };

  return {
    agents,
    target,
    forbiddenAgentRefs: dedupeRefs(forbiddenAgentRefs),
    forbiddenTargetRefs: dedupeRefs(forbiddenTargetRefs),
    suppressed: false,
  };
}

export function buildMulticaCommentUrl(p: {
  webUrl: string;
  workspaceSlug: string;
  issueKey: string;
  commentId: string;
}): string {
  const base = String(p.webUrl ?? "").trim().replace(/\/+$/, "");
  const slug = String(p.workspaceSlug ?? "").trim().replace(/^\/+|\/+$/g, "");
  if (!base || !slug) return `${p.issueKey}#comment-${p.commentId}`;
  return `${base}/${encodeURIComponent(slug)}/issues/${encodeURIComponent(p.issueKey)}#comment-${encodeURIComponent(p.commentId)}`;
}

export function formatMulticaOutboundComment(p: {
  agent: MulticaAgentSpec;
  authorKind: string;
  projectName: string;
  threadTitle: string;
  permalink: string;
  text: string;
  dispatchId: string;
}): string {
  const body = String(p.text ?? "").trim().slice(0, 6_000);
  const authorLabel = p.authorKind === "agent" ? "GetBB agent" : "GetBB user";
  return [
    `[@${p.agent.name}](mention://agent/${p.agent.agentId})`,
    "",
    body,
    "",
    "---",
    `Source: ${authorLabel} · ${p.projectName} › ${p.threadTitle} · ${p.permalink}`,
    `Reply directly to this comment in this Multica thread (keep --parent on this comment); do not trigger GetBB mentions back. [no-ping]`,
    `<!-- getbb-dispatch:${p.dispatchId} -->`,
  ].join("\n");
}

export function formatGetbbSentNotice(p: { agentName: string; issueKey: string; commentUrl: string }): string {
  return `[From: Multica] Sent to ${p.agentName} in ${p.issueKey}: ${p.commentUrl} [no-ping]`;
}

export function formatGetbbReplyNotice(p: { agentName: string; text: string; replyUrl: string }): string {
  const clean = String(p.text ?? "").trim().slice(0, 14_000);
  return `[From: ${p.agentName}] ${clean}\n\n(Multica: ${p.replyUrl}) [no-ping]`;
}

export function isMulticaBridgeMessage(text: string): boolean {
  const raw = String(text ?? "");
  return /^\s*\[From:\s*Multica\]/i.test(raw) || /\(Multica:\s*https?:\/\/[^)\s]+\)/i.test(raw);
}

export function formatGetbbUnlinkedReplyNotice(p: {
  agentName: string;
  issueKey: string;
  threadUrl: string;
}): string {
  return `[From: Multica] ${p.agentName} replied in ${p.issueKey} without linking to this request comment — not guessing. Check the thread: ${p.threadUrl} (still waiting for a direct reply). [no-ping]`;
}

export function formatGetbbTimeoutNotice(p: {
  agentName: string;
  issueKey: string;
  threadUrl: string;
  waitHours?: number;
}): string {
  const hours = Number.isFinite(p.waitHours) && (p.waitHours ?? 0) > 0 ? Math.round((p.waitHours ?? 3) * 10) / 10 : 3;
  return `[From: Multica] No reply from ${p.agentName} in ${p.issueKey} after ${hours}h — check the thread: ${p.threadUrl} [no-ping]`;
}

export function formatTargetSelectionPrompt(targets: readonly MulticaTargetSpec[]): string {
  const lines = targets.map((t, i) => `${i + 1}. \`#${t.id}\` — ${t.issueKey} · ${t.label}`);
  return [
    "[From: Multica] Pick an allowed Multica flat & thread for this GetBB dialog (saved for future mentions in this thread):",
    ...lines,
    "Reply with `#<id>` or pick it from `#` autocomplete. [no-ping]",
  ].join("\n");
}

export function formatForbiddenRouteNotice(p: {
  forbiddenRefs: readonly string[];
  allowedTargets: readonly MulticaTargetSpec[];
}): string {
  const seen = new Set<string>();
  const uniqRefs = p.forbiddenRefs.filter((r) => {
    const k = r.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const allowedList = p.allowedTargets.map((t) => `\`${t.id}\``).join(", ") || "none";
  return `[From: Multica] Access denied: route/agent (${uniqRefs.join(", ")}) is not in this workspace allowlist. Allowed routes: ${allowedList}. [no-ping]`;
}
