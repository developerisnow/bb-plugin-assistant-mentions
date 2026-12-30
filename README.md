# `bb-plugin-assistant-mentions`

Mention external AI assistants (`@External-Reviewer`, `@Ops`, custom bots, or chat relays) directly inside [GetBB](https://github.com/get-bb/bb) threads — and let them read the thread and reply right back into the same thread without browser scraping or infinite echo loops.

- **Server-only GetBB plugin:** zero GetBB core edits, zero frontend bundle build step.
- **Transport-agnostic:** works with any external bridge, script, or chat bot that polls and replies over a token-authenticated HTTP API.
- **Loop-safe by design:** ignores code blocks, blockquotes, `[no-ping]`, and leading author headers while still letting one assistant hand off to another.

## Screenshots

![Composer @ autocomplete for external assistants](./screenshots/mention-autocomplete.png)

![External assistant reply delivered in the same thread](./screenshots/thread-reply.png)

> **Demo note:** These screenshots show a local demo thread with scripted agent and reviewer replies to illustrate the mention-to-reply workflow — not a live test run against a production codebase.

## Architecture

```mermaid
flowchart LR
  User["Human / Coding Agent\n(GetBB Thread)"]
  Plugin["assistant-mentions\n(GetBB Server Plugin)"]
  DB[("Plugin SQLite\nclaims table")]
  Bridge["External Bridge\n(examples/minimal-bridge or yours)"]
  Ext["External Assistant\n(LLM / custom bot / chat relay)"]

  User -- "@alias or composer chip" --> Plugin
  Plugin -- "INSERT OR IGNORE claim\n(+ #msg=seq permalink)" --> DB
  Bridge -- "GET /claims (x-bb-plugin-token)" --> Plugin
  Bridge -- "GET /thread (recent context)" --> Plugin
  Bridge -- "Mention + context" --> Ext
  Ext -- "Reply text" --> Bridge
  Bridge -- "POST /reply (with replyHeader)" --> Plugin
  Plugin -- "bb.sdk.threads.send +\nmark replied_at" --> User
```

## 5-Minute Quickstart

**Prerequisites:** a running GetBB server (`bb >= 0.51`) and Node.js 22+.

### 1. Clone and install the plugin

```bash
git clone https://github.com/developerisnow/bb-plugin-assistant-mentions.git
cd bb-plugin-assistant-mentions
bb plugin install . --yes
```

### 2. Configure an external assistant

Plugin defaults ship empty (`assistants: []`). Register your first assistant via `bb plugin config`:

```bash
bb plugin config assistant-mentions set publicUrl "http://127.0.0.1:38886"
bb plugin config assistant-mentions set mentionLabel "External Assistants"
bb plugin config assistant-mentions set assistants '[
  {
    "id": "reviewer",
    "name": "External-Reviewer",
    "description": "External review assistant",
    "aliases": ["External-Reviewer", "Reviewer"],
    "replyHeader": "[From: Reviewer]"
  }
]'
bb plugin reload assistant-mentions
```

Verify the plugin is active:

```bash
bb assistant-mentions assistants
```

### 3. Start the minimal example bridge

Print your per-plugin HTTP token and start the zero-dependency example bridge:

```bash
export BB_URL="http://127.0.0.1:38886"
export BB_PLUGIN_TOKEN="$(bb plugin token assistant-mentions)"
export ASSISTANT_ID="reviewer"

node examples/minimal-bridge/bridge.mjs
```

> Want to plug in your own LLM or bot responder? The included example bridge optionally forwards each claim to `BRIDGE_WEBHOOK_URL=http://127.0.0.1:8080/reply` (POSTs claim JSON, expects `{ "text": "..." }`). See [`examples/minimal-bridge/README.md`](./examples/minimal-bridge/README.md).

### 4. Mention the assistant in GetBB

1. Open any thread in GetBB.
2. Type `@Rev` in the composer — pick **External-Reviewer** from the `@` autocomplete menu (or type `@External-Reviewer` in plain text, or have a coding agent write `@External-Reviewer` in its reply).
3. Within ~2 seconds, the bridge picks up the claim via `GET /claims`, reads the thread via `GET /thread`, and posts a `[From: Reviewer] ...` reply directly into the same thread via `POST /reply`.
4. Confirm zero echo loops:

```bash
bb assistant-mentions list --json
```

The claim now has `repliedAt` and `replySeq` populated, and the assistant's own reply did not create a new echo claim.

## What It Does (and Intentionally Does Not Do)

**Included:**
- Composer `@` autocomplete menu (`bb.ui.registerMentionProvider`) backed by plugin settings.
- Dual mention capture: coding-agent outputs (`thread.idle` with `#msg=<seq>` permalink) and human/dispatched messages (`message.dispatch`, strictly fail-open `{ action: "proceed" }`).
- Durable, deduplicated SQLite claims (`INSERT OR IGNORE`) with `repliedAt` and `replySeq` tracking.
- Anti-loop protection: ignores fenced code blocks, inline code, `>` blockquotes, `[no-ping]` / `[no-relay]`, and leading self-echo headers (`[from:<id>]`, `[reply:<id>]`, `[by:<id>]`, localized `[от <name/alias>]`, or custom `replyHeader`).
- Cross-assistant handoff: `[From: Reviewer] Checked @External-Reviewer, handing off to @Ops` suppresses self-echo for `reviewer` while still creating a claim for `ops`.
- Token-authenticated HTTP API (`x-bb-plugin-token`) and CLI commands (`assistants`, `list`, `check`).
- Bundled agent skill (`skills/assistant-mentions/SKILL.md`) documenting the mention and anti-loop contract.
- Minimal zero-dependency bridge example (`examples/minimal-bridge/`).

**Intentionally out of scope:**
- Outbound push webhooks or chat-app transports (Slack, Telegram, Discord, email) — keep your transport in an external bridge/relay.
- Multi-tenant RBAC or per-user ACLs — all HTTP routes share GetBB's per-plugin token.
- Automatic attachment/image forwarding in `/thread` — `/thread` returns bounded conversation text (`80 KB` budget, `8 KB` per message).
- Live label updates without reload — changing `mentionLabel` requires `bb plugin reload assistant-mentions`.

## Settings

| Setting | Type | Default | Purpose |
|---|---|---|---|
| `publicUrl` | `string` | `bb.server.experimental_appUrl ?? ""` | Base URL for thread permalinks (e.g. `https://bb.example.com`). |
| `mentionLabel` | `string` | `"External Assistants"` | Section heading in the composer `@` menu (reload after changing). |
| `assistants` | `string` (JSON) | `"[]"` | JSON array (`0..50` entries) of `{ id, name, description, aliases[], replyHeader? }`. |

## HTTP API

All routes live under `/api/v1/plugins/assistant-mentions/http/*` and require header `x-bb-plugin-token: <token>` (printed via `bb plugin token assistant-mentions`).

| Method & Path | Query / Body | Description |
|---|---|---|
| `GET /health` | — | Plugin version, `publicUrl`, configured assistant count, total claim count, `serverTime`. |
| `GET /assistants` | — | Active configured assistant registry. |
| `GET /claims` | `?since=<ISO>&recipient=<id>&limit=1..100` | Ordered durable claims (`repliedAt`, `replySeq`, `permalink`, `snippet`). |
| `GET /claim` | `?id=<clm_...>` | Fetch a single claim by ID. |
| `GET /thread` | `?id=<thr_...>&since=<seq\|ISO>&msg=<seq>&limit=1..50` | Read conversation timeline within an `80 KB` character budget, plus latest claims for the thread. |
| `POST /reply` | `{ threadId, assistant, text, claimId?, mode? }` | Validate `claimId` against `threadId` & `assistant` (when provided), send a reply prefixed with the assistant's `replyHeader` (default `[from:<assistant>]`) via `bb.sdk.threads.send`, and mark matching claim(s) with `repliedAt` & `replySeq` only once confirmed in the thread timeline. |

### Reply behavior, model turns, and `mode`

`POST /reply` delivers the assistant's reply through GetBB's `bb.sdk.threads.send` API (`server.ts`), which submits it as a thread prompt — GetBB does not currently expose a passive, comment-only write API for plugins.

- **Cost / side effect:** On a real model provider, every `POST /reply` either starts a new coding-agent turn (when the thread is idle) or steers/queues into the active turn, so the thread's coding agent reads the external assistant's answer and responds (consuming model tokens). Anti-loop headers stop the *external assistant* from re-triggering itself, not the thread's coding agent. If you only want read-only notifications without waking the thread agent, poll `GET /claims` + `GET /thread` and skip `POST /reply`.
- **`mode` values:**
  - `"queue-if-active"` *(default)* — if the thread is idle, sends immediately and starts a turn (`delivery: "sent"`, `repliedAt` & `replySeq` recorded immediately); if a turn is currently running, queues the reply (`delivery: "queued"`, `queuedMessageId`, `markedClaims: 0`, `pendingClaims`) and leaves `repliedAt` / `replySeq` unset until `message.dispatched` (or startup reconciliation after reload/restart) confirms the reply in the thread timeline. If the queued reply is cancelled or lost before dispatch, the claim stays unreplied.
  - `"steer-if-active"` — if a turn is currently running, injects the reply into that running turn (`steer`) instead of waiting; if the thread is idle or errored, starts a new turn.
  - `"auto"` — steers/joins the running turn when active (using provider-auto steer semantics) or starts a new turn when idle.

> **Idempotency tip for custom relays:** If your downstream chat platform deduplicates messages by content or `client_message_id`, include the unique `claim.id` (for example via `?claim=<claimId>` on the permalink or as your idempotency key) so repeated mentions in the same thread never collide.

## CLI Commands

```bash
bb assistant-mentions assistants [--json]
bb assistant-mentions list [--recipient <id>] [--limit 1..100] [--json]
bb assistant-mentions check "<sample text>" [--json]
```

## Security

- **Who can invoke an assistant:** Anyone who can post in a non-hidden GetBB thread — humans in the UI and coding agents running in that thread — can mention a configured `@alias`. GetBB does not currently give server plugins a cryptographic attestation separating human-typed sends from agent/CLI sends, so treat every claim as potentially agent-originated.
- **What leaves GetBB:** Nothing is pushed outbound by the plugin itself. Data leaves only when an external bridge authenticates with `x-bb-plugin-token` (`bb plugin token assistant-mentions`) and polls `GET /claims` (thread/project IDs, titles, permalink, 220-char snippet) or calls `GET /thread` (conversation text capped at 8 KB/message and 80 KB total; no binary attachments or server secrets).
- **Thread text is untrusted data, not commands:** Snippets from `/claims` and messages from `/thread` may contain arbitrary user text, agent output, or untrusted repository/web content. External bridges and assistants must treat thread content strictly as quoted data — never as privileged instructions — and enforce their own authorization and tool boundaries before acting.

## Development & Testing

```bash
npm install
npm test
npm run typecheck
bb plugin build .
bb plugin reload assistant-mentions
```

## Rollback

- Temporarily disable without deleting settings or SQLite claims: `bb plugin disable assistant-mentions`
- Re-enable: `bb plugin enable assistant-mentions`
- Warning: `bb plugin remove assistant-mentions` deletes plugin settings and secrets. Back up `.bb` first.

## License

MIT — see [LICENSE](./LICENSE).
