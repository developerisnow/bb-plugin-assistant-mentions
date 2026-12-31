// Declarative bb.settings descriptors and parser for the optional Multica provider.
import { z } from "zod";
import {
  DEFAULT_MULTICA_AGENT_LABEL,
  DEFAULT_MULTICA_TARGET_LABEL,
  UUID_RE,
  parseMulticaAgentsJson,
  parseMulticaTargetsJson,
  parseMulticaTokenSource,
  type MulticaConfig,
} from "./multica-types.ts";

export const DEFAULT_MULTICA_CONFIG: MulticaConfig = {
  enabled: false,
  mode: "direct",
  apiUrl: "",
  webUrl: "",
  workspaceSlug: "",
  workspaceId: "",
  tokenSource: "",
  brokerBin: "",
  brokerTaskRef: "",
  agentLabel: DEFAULT_MULTICA_AGENT_LABEL,
  targetLabel: DEFAULT_MULTICA_TARGET_LABEL,
  agents: [],
  targets: [],
};

const optionalUrl = z
  .string()
  .refine((v) => v === "" || /^https?:\/\/[^\s/]+(?:\/[^\s]*)?$/.test(v.trim()), {
    message: "Must be empty or a valid http(s) URL",
  });

export const MULTICA_SETTINGS_DESCRIPTORS = {
  multicaEnabled: {
    type: "boolean" as const,
    label: "Enable Multica Agents Provider",
    description: "Optional built-in provider to @mention allowlisted Multica agents directly from GetBB threads (off by default).",
    default: false,
  },
  multicaMode: {
    type: "string" as const,
    label: "Multica Transport Mode",
    description: "'direct' (plugin calls Multica API via broker/file/env token) or 'bridge' (external broker-side relay polls plugin HTTP API).",
    default: "direct",
    experimental_schema: z.enum(["direct", "bridge"]),
  },
  multicaApiUrl: {
    type: "string" as const,
    label: "Multica API URL",
    description: "Base HTTP(S) URL of the Multica API (required in direct mode, e.g. http://127.0.0.1:18531).",
    default: "",
    experimental_schema: optionalUrl,
  },
  multicaWebUrl: {
    type: "string" as const,
    label: "Multica Web URL",
    description: "Base HTTPS URL used in clickable Multica comment links (e.g. https://bb.example.com).",
    default: "",
    experimental_schema: optionalUrl,
  },
  multicaWorkspaceSlug: {
    type: "string" as const,
    label: "Multica Workspace Slug",
    description: "Workspace slug used in clickable comment links (e.g. my-team).",
    default: "",
  },
  multicaWorkspaceId: {
    type: "string" as const,
    label: "Multica Workspace ID",
    description: "Multica workspace UUID sent in X-Workspace-ID header (direct mode).",
    default: "",
    experimental_schema: z.string().refine((v) => v === "" || UUID_RE.test(v.trim()), { message: "Must be empty or a UUID" }),
  },
  multicaTokenSource: {
    type: "string" as const,
    label: "Multica Token Source",
    description: "Credential reference only (never a raw token): broker:<item>, file:/abs/path (0600), or env:VAR_NAME.",
    default: "",
    experimental_schema: z.string().superRefine((val, ctx) => {
      const res = parseMulticaTokenSource(val);
      if (!res.ok) ctx.addIssue({ code: "custom", message: res.error });
    }),
  },
  multicaBrokerBin: {
    type: "string" as const,
    label: "Secret Broker Binary Path",
    description: "Optional absolute path to secret-broker-mcp binary (defaults to ~/.local/bin/secret-broker-mcp).",
    default: "",
  },
  multicaBrokerTaskRef: {
    type: "string" as const,
    label: "Secret Broker Task Ref",
    description: "Optional task reference logged with secret-broker credential reads.",
    default: "",
  },
  multicaAgentLabel: {
    type: "string" as const,
    label: "Multica Agents Menu Label",
    description: "Section heading for Multica agents in composer @ menu (reload after changing).",
    default: DEFAULT_MULTICA_AGENT_LABEL,
    experimental_schema: z.string().trim().min(1).max(80),
  },
  multicaTargetLabel: {
    type: "string" as const,
    label: "Multica Targets Menu Label",
    description: "Section heading for allowlisted Multica flat/thread targets in composer @/# menu.",
    default: DEFAULT_MULTICA_TARGET_LABEL,
    experimental_schema: z.string().trim().min(1).max(80),
  },
  multicaAgents: {
    type: "string" as const,
    label: "Allowed Multica Agents (JSON)",
    description: "Explicit deny-by-default allowlist: [{ id, agentId (UUID), name, description?, aliases[] }].",
    experimental_multiline: true,
    default: "[]",
    experimental_schema: z.string().superRefine((val, ctx) => {
      const res = parseMulticaAgentsJson(val);
      if (!res.ok) ctx.addIssue({ code: "custom", message: res.error });
    }),
  },
  multicaTargets: {
    type: "string" as const,
    label: "Allowed Multica Flats & Threads (JSON)",
    description: "Explicit allowlist: [{ id, label, issueId (UUID), issueKey, parentCommentId (UUID), description? }].",
    experimental_multiline: true,
    default: "[]",
    experimental_schema: z.string().superRefine((val, ctx) => {
      const res = parseMulticaTargetsJson(val);
      if (!res.ok) ctx.addIssue({ code: "custom", message: res.error });
    }),
  },
};

export function parseMulticaConfig(vals: Record<string, unknown>, prev: MulticaConfig): MulticaConfig {
  const str = (k: string, fb = "") => (typeof vals[k] === "string" ? String(vals[k]).trim() : fb);
  const parsedAgents = parseMulticaAgentsJson(str("multicaAgents", "[]"));
  const parsedTargets = parseMulticaTargetsJson(str("multicaTargets", "[]"));
  return {
    enabled: vals.multicaEnabled === true,
    mode: str("multicaMode") === "bridge" ? "bridge" : "direct",
    apiUrl: str("multicaApiUrl"),
    webUrl: str("multicaWebUrl"),
    workspaceSlug: str("multicaWorkspaceSlug"),
    workspaceId: str("multicaWorkspaceId"),
    tokenSource: str("multicaTokenSource"),
    brokerBin: str("multicaBrokerBin"),
    brokerTaskRef: str("multicaBrokerTaskRef"),
    agentLabel: str("multicaAgentLabel") || DEFAULT_MULTICA_AGENT_LABEL,
    targetLabel: str("multicaTargetLabel") || DEFAULT_MULTICA_TARGET_LABEL,
    agents: parsedAgents.ok ? parsedAgents.agents : prev.agents,
    targets: parsedTargets.ok ? parsedTargets.targets : prev.targets,
  };
}
