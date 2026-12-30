// Claim DTO mapping and CLI subcommands for assistant-mentions.
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { extractMentions, type AssistantSpec } from "./parser.ts";

export interface ClaimRow {
  id: string;
  dedupe_key: string;
  recipient_id: string;
  recipient_name: string;
  matched_alias: string;
  source_kind: string;
  author_kind: string;
  author_id: string | null;
  project_id: string;
  project_name: string;
  thread_id: string;
  thread_title: string;
  permalink: string;
  snippet: string;
  created_at: string;
  replied_at?: string | null;
  reply_seq?: number | null;
}

export interface ClaimDto {
  id: string;
  recipientId: string;
  recipientName: string;
  matchedAlias: string;
  sourceKind: string;
  authorKind: string;
  authorId: string | null;
  projectId: string;
  projectName: string;
  threadId: string;
  threadTitle: string;
  permalink: string;
  snippet: string;
  createdAt: string;
  repliedAt: string | null;
  replySeq: number | null;
}

export function toDto(row: ClaimRow): ClaimDto {
  return {
    id: row.id,
    recipientId: row.recipient_id,
    recipientName: row.recipient_name,
    matchedAlias: row.matched_alias,
    sourceKind: row.source_kind,
    authorKind: row.author_kind,
    authorId: row.author_id,
    projectId: row.project_id,
    projectName: row.project_name,
    threadId: row.thread_id,
    threadTitle: row.thread_title,
    permalink: row.permalink,
    snippet: row.snippet,
    createdAt: row.created_at,
    repliedAt: row.replied_at ?? null,
    replySeq: row.reply_seq ?? null,
  };
}

export function registerAssistantMentionsCli(
  bb: BbPluginApi,
  db: ReturnType<BbPluginApi["storage"]["database"]>,
  getAssistants: () => readonly AssistantSpec[],
): void {
  bb.cli.register(
    defineCli({
      name: "assistant-mentions",
      summary: "Inspect external assistant mentions and registry",
      commands: {
        assistants: cliCommand({
          summary: "List configured assistants and their @aliases",
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          run(input) {
            const assistants = getAssistants();
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, assistants }, null, 2) };
            }
            if (assistants.length === 0) {
              return {
                exitCode: 0,
                stdout: "No external assistants configured. Set plugin setting 'assistants' via bb plugin config.",
              };
            }
            const lines = assistants.map(
              (a) => `${a.id.padEnd(10)} ${a.name} (${a.aliases.map((x) => `@${x}`).join(", ")})`,
            );
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        list: cliCommand({
          summary: "List recent assistant mention claims",
          options: {
            recipient: { type: "string", description: "Filter by assistant id (e.g. reviewer, ops-bot)" },
            limit: { type: "integer", min: 1, max: 100, default: 20, description: "Max rows to return (1..100)" },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          run(input) {
            const limit = Math.min(100, Math.max(1, Math.trunc(Number(input.options.limit ?? 20))));
            const recipient = typeof input.options.recipient === "string" ? input.options.recipient.trim().toLowerCase() : "";
            const rows = (
              recipient
                ? db
                    .prepare("SELECT * FROM claims WHERE recipient_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
                    .all(recipient, limit)
                : db.prepare("SELECT * FROM claims ORDER BY created_at DESC, id DESC LIMIT ?").all(limit)
            ) as ClaimRow[];
            const claims = rows.map(toDto);
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, claims }, null, 2) };
            }
            if (claims.length === 0) return { exitCode: 0, stdout: "No claims recorded." };
            const lines = claims.map(
              (r) => `${r.createdAt} ${r.id} @${r.recipientId} (${r.sourceKind}) ${r.projectName} › ${r.threadTitle} ${r.permalink}`,
            );
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
        check: cliCommand({
          summary: "Dry-run the mention parser against a sample text",
          positionals: [{ name: "text", description: "Text to inspect for @assistant mentions", required: true }],
          options: {
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          run(input) {
            const matches = extractMentions({ text: input.positionals.text }, getAssistants()).map((m) => ({
              id: m.assistant.id,
              name: m.assistant.name,
              matchedAlias: m.matchedAlias,
              via: m.via,
            }));
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, matches }, null, 2) };
            }
            return {
              exitCode: 0,
              stdout: matches.length
                ? matches.map((m) => `${m.id} (${m.matchedAlias})`).join("\n")
                : "No assistant mentions matched.",
            };
          },
        }),
      },
    }),
  );
}
