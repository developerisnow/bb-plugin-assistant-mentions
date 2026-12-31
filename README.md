# `bb-plugin-assistant-mentions`

> **[Быстрый старт на русском (1 страница со скриншотами)](./docs/ru/quickstart.md)**

## Быстрый старт (RU)

**Зачем это:** зовите внешних AI-ассистентов (**Claude Code, Codex, агентов Multica, Duet, Dots, Grok** или своего бота) через `@` прямо в треде [GetBB](https://github.com/get-bb/bb) — ответ приходит в тот же тред без копипаста и без бесконечных эхо-петель.

### Кого можно подключить

| Ассистент | Как подключается | Статус |
|---|---|---|
| **Claude Code** | Встроенный локальный CLI-мост (`assistant-mentions-setup` / `service.mjs --agent claude`, `claude -p --tools ""`) | **Проверено** (живой ответ в треде, macOS) |
| **Codex** | Встроенный локальный CLI-мост (`assistant-mentions-setup` / `service.mjs --agent codex`, `codex exec -s read-only`) | **Проверено** (живой ответ в треде, Linux и macOS) |
| **Агенты Multica** (`OMPi-1`, `agy-3` и др.) | Встроенный опциональный провайдер внутри плагина (`multicaEnabled: false` по умолчанию; режимы `direct` и брокерский `bridge`, только разрешённые флэты/треды) | **Проверено** (живой ответ агента из треда Multica обратно в GetBB) |
| **Duet** | Внешний HTTP-мост: опрос `GET /claims` → `GET /thread` → `POST /reply` с токеном `x-bb-plugin-token` | **Проверено** (живой ответ в треде через внешний HTTP-мост) |
| **Dots** | Внешний HTTP-мост через HTTP API плагина (`GET /claims` → `POST /reply`) или `BRIDGE_WEBHOOK_URL` | Через HTTP API, **не проверено нами** |
| **Grok** | Внешний HTTP-мост через HTTP API плагина, `BRIDGE_WEBHOOK_URL` или `BRIDGE_AGENT=command` | Через HTTP API, **не проверено нами** |
| **Свой бот / webhook** | `BRIDGE_WEBHOOK_URL` (`POST` JSON → `{ "text": "..." }`) или прямой HTTP API плагина | **Проверено** (автотесты и чистый демо-стенд) |

**Установка одним сообщением** (для локальных `Claude Code` или `Codex`) — просто отправьте это своему агенту в GetBB:

```text
Установи плагин командой bb plugin install git:https://github.com/developerisnow/bb-plugin-assistant-mentions@v0.7.4 --yes, открой его скилл assistant-mentions-setup (путь есть в bb plugin list --json) и проведи меня до первого ответа ассистента в этом треде.
```

**Что увидишь:** агент задаст один вопрос (кого звать — по умолчанию второй уже установленный локальный CLI `claude` или `codex`), сам настроит плагин, поднимет локальный мост как службу, позовёт ассистента в этом треде и покажет его первый ответ `[From: ...]`, а в конце даст команды остановки и удаления в одну строку.

**Честно до установки:**
- Каждый ответ внешнего ассистента запускает ход агента в треде (`bb.sdk.threads.send`) и тратит токены (и локальный `claude`/`codex` тоже тратит свои токены). При сбое CLI мост делает до 3 попыток с паузой и останавливается (причина видна в `service.mjs status`).
- Встроенный мост работает только с локальным `localhost` (`127.0.0.1`) и не открывает портов наружу. Голосовой ассистент пока не входит (ему нужен доступ снаружи).
- Хранение секретов (`0600`): токен плагина никогда не печатается в тред (хранится в `~/.bb-assistant-mentions/<id>.token`). Если при установке моста для `claude` в окружении задан `CLAUDE_CODE_OAUTH_TOKEN`, он тоже копируется в `~/.bb-assistant-mentions/<id>.env` (`0600`, никогда не попадает в `launchd` plist или логи).
- Доступ CLI к диску: `claude` запускается с `--tools ""` (инструменты отключены); `codex` запускается из пустой временной папки с `-s read-only` (запись запрещена, но режим `read-only` всё равно может читать файлы на диске, доступные вашему пользователю ОС).
- Linux и macOS проверены; Windows — **не проверено**.

---

## One-Message Quickstart (EN)

**Why:** `@mention` external AI assistants (**Claude Code, Codex, Multica Agents, Duet, Dots, Grok**, or your own bot) right inside a [GetBB](https://github.com/get-bb/bb) thread — and get their replies in the exact same thread without copy-pasting or infinite echo loops.

### Supported Assistants

| Assistant | How it connects | Status |
|---|---|---|
| **Claude Code** | Built-in local CLI bridge (`assistant-mentions-setup` / `service.mjs --agent claude`, `claude -p --tools ""`) | **Verified** (live thread reply, macOS) |
| **Codex** | Built-in local CLI bridge (`assistant-mentions-setup` / `service.mjs --agent codex`, `codex exec -s read-only`) | **Verified** (live thread reply, Linux & macOS) |
| **Multica Agents** (`OMPi-1`, `agy-3`, etc.) | Built-in optional provider inside this plugin (`multicaEnabled: false` by default; `direct` or broker-side `bridge` mode, allowlisted flats/threads only) | **Verified** (live Multica agent reply back into GetBB thread) |
| **Duet** | External HTTP bridge polling `GET /claims` → `GET /thread` → `POST /reply` with `x-bb-plugin-token` | **Verified** (live thread reply via custom HTTP bridge) |
| **Dots** | External HTTP bridge via the plugin HTTP API (`GET /claims` → `POST /reply`) or `BRIDGE_WEBHOOK_URL` | Via HTTP API, **not verified by us** |
| **Grok** | External HTTP bridge via the plugin HTTP API, `BRIDGE_WEBHOOK_URL`, or `BRIDGE_AGENT=command` | Via HTTP API, **not verified by us** |
| **Custom bot / webhook** | `BRIDGE_WEBHOOK_URL` (`POST` claim JSON → `{ "text": "..." }`) or direct HTTP API | **Verified** (unit tests & clean demo stand) |

**Send this one message to your GetBB agent** (for local `Claude Code` or `Codex`):

```text
Install the plugin with bb plugin install git:https://github.com/developerisnow/bb-plugin-assistant-mentions@v0.7.4 --yes, open its assistant-mentions-setup skill (path is in bb plugin list --json), and walk me through to the first assistant reply in this thread.
```

**What you will see:** your agent asks one question (who to summon — defaulting to your other locally installed CLI, `claude` or `codex`), configures the plugin without overwriting existing `publicUrl`/`mentionLabel`, starts the localhost-only bridge as a background service (`systemd --user` on Linux / `launchd` on macOS), runs a live mention check right in the thread until `[From: ...]` lands, and prints 1-command stop/start/uninstall instructions.

**Before you install:**
- Every reply starts or steers a thread turn (`bb.sdk.threads.send`) and spends model tokens (plus tokens for the summoned local CLI). Failed claims back off and stop after 3 attempts (`BRIDGE_MAX_ATTEMPTS`) so a broken CLI cannot burn tokens in a loop; reasons show up in `service.mjs status`.
- The built-in bridge talks only to `localhost` (`127.0.0.1`) with no inbound ports. Voice assistants are not included yet (they need external exposure).
- Stored secrets (`0600`): the plugin token is never printed into the thread (`~/.bb-assistant-mentions/<id>.token`). When installing a `claude` bridge while `CLAUDE_CODE_OAUTH_TOKEN` is set in your shell, `service.mjs` also stores it in `~/.bb-assistant-mentions/<id>.env` (`0600`, never in `launchd` plists or logs).
- Local CLI disk access: `claude` runs with `--tools ""` (tools disabled). `codex` runs from an empty temporary directory with `-s read-only` (writes blocked, but `read-only` can still read host files accessible to your OS user).
- Verified on Linux and macOS; Windows is **not verified**.

---

## Screenshots

![Composer @ autocomplete showing Claude Code, Codex, Duet, Dots, and Grok](./screenshots/mention-autocomplete.png)

![Two different assistants (Codex and Duet) replying in the same GetBB thread](./screenshots/thread-reply.png)

> **Demo note:** These screenshots were captured on a clean local GetBB stand with scripted thread responses to illustrate the 5-assistant `@` menu and two different assistants (`Codex` + `Duet`) replying in one thread via real plugin claims and `POST /reply` (zero echo loops).

---

## Short Recipes (Verified Connection Methods)

### 1. Local `Claude Code` CLI (Verified)

Register the assistant (preserving existing entries) and install the background bridge service:

```bash
bb plugin config assistant-mentions set assistants '[
  {"id":"claude","name":"Claude Code","description":"Local Claude Code CLI bridge","aliases":["Claude Code","Claude"],"replyHeader":"[From: Claude Code]"}
]'
bb plugin reload assistant-mentions
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" install --assistant claude --agent claude --bb-url http://127.0.0.1:38886
```

### 2. Local `Codex` CLI (Verified)

```bash
bb plugin config assistant-mentions set assistants '[
  {"id":"codex","name":"Codex","description":"Local Codex CLI bridge","aliases":["Codex"],"replyHeader":"[From: Codex]"}
]'
bb plugin reload assistant-mentions
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" install --assistant codex --agent codex --bb-url http://127.0.0.1:38886
```

### 3. Multica Agents — Built-in Optional Provider (Verified, Off by Default)

The plugin ships a built-in Multica provider (`multicaEnabled: false` by default) that adds allowlisted **Multica Agents** (`@`) and **Multica Flats & Threads** (`@` / `#`) right next to External Assistants in the composer menu:

- **Remembered binding:** pick an agent + flat/thread once (via `#<targetId>` chip/text or the one-time prompt when multiple targets are allowed). The `(GetBB thread -> Multica flat & thread)` pair is saved in SQLite and reused automatically on subsequent mentions.
- **Reply-only, idempotent, anti-loop:** every target requires an existing `parentCommentId` UUID (root comments are blocked), `dedupe_key` enforces 1 call = 1 comment, confirmation with a clickable Multica comment link posts back to GetBB (`[From: Multica] ... [no-ping]`), and the Multica agent's reply returns into the exact same GetBB thread (`[From: <Agent>] ...`) without triggering loops.
- **Tenant isolation & broker-only tokens:** tenants see ONLY their explicit `multicaAgents` and `multicaTargets` allowlists (unlisted targets/agents return `403`). Raw plaintext tokens are rejected; use `multicaTokenSource` (`broker:<item>`, `file:/abs/path` `0600`, or `env:VAR_NAME`) in `direct` mode, or set `multicaMode: "bridge"` and run `examples/minimal-bridge/multica-bridge.mjs` on your secret-broker host so Multica PATs never touch tenant GetBB servers.

```bash
bb plugin config assistant-mentions set multicaEnabled true
bb plugin config assistant-mentions set multicaMode "direct"   # or "bridge" for broker-isolated tenant hosts
bb plugin config assistant-mentions set multicaApiUrl "http://127.0.0.1:18531"
bb plugin config assistant-mentions set multicaWebUrl "https://bb.example.com"
bb plugin config assistant-mentions set multicaWorkspaceSlug "my-team"
bb plugin config assistant-mentions set multicaWorkspaceId "<WORKSPACE_UUID>"
bb plugin config assistant-mentions set multicaTokenSource "broker:my-multica-pat"
bb plugin config assistant-mentions set multicaAgents '[{"id":"ompi-1","agentId":"<AGENT_UUID>","name":"OMPi-1","aliases":["OMPi-1"]}]'
bb plugin config assistant-mentions set multicaTargets '[{"id":"ops-main","label":"Ops Thread","issueId":"<ISSUE_UUID>","issueKey":"OPS-10","parentCommentId":"<THREAD_ROOT_UUID>","defaultAgentId":"ompi-1","aliases":["ops-main"]}]'
bb plugin reload assistant-mentions
```

### 4. External Assistant via HTTP API — e.g. `Duet` (Verified) or Custom Bridge for `Dots` / `Grok`

Register any external assistant in `assistants` JSON (for example `duet`, `dots`, `grok`), reload, and connect your relay over the plugin HTTP API using `x-bb-plugin-token` (`bb plugin token assistant-mentions`):

```bash
TOKEN="$(bb plugin token assistant-mentions)"
# 1. Poll new claims for your assistant
curl -sS -H "x-bb-plugin-token: $TOKEN" \
  "http://127.0.0.1:38886/api/v1/plugins/assistant-mentions/http/claims?recipient=duet&limit=20"
# 2. Read recent thread context
curl -sS -H "x-bb-plugin-token: $TOKEN" \
  "http://127.0.0.1:38886/api/v1/plugins/assistant-mentions/http/thread?id=<THREAD_ID>&limit=20"
# 3. Post the assistant's reply back into the exact same thread
curl -sS -X POST -H "x-bb-plugin-token: $TOKEN" -H "content-type: application/json" \
  -d '{"threadId":"<THREAD_ID>","assistant":"duet","claimId":"<CLAIM_ID>","text":"Your reply here"}' \
  "http://127.0.0.1:38886/api/v1/plugins/assistant-mentions/http/reply"
```

### 5. Custom HTTP Webhook (Verified)

If your bot already exposes an HTTP endpoint accepting `{ claim, thread, messages }` and returning `{ "text": "..." }`, reuse the built-in bridge with zero extra polling code:

```bash
export BB_URL="http://127.0.0.1:38886"
export BB_PLUGIN_TOKEN_FILE="$HOME/.bb-assistant-mentions/duet.token"
export ASSISTANT_ID="duet"
export BRIDGE_WEBHOOK_URL="http://127.0.0.1:8080/reply"
node "<PLUGIN_ROOT>/examples/minimal-bridge/bridge.mjs"
```

---

## Overview & Technical Reference

- **Server-only GetBB plugin:** zero GetBB core edits, zero frontend bundle build step.
- **Transport-agnostic:** ships with a localhost-only local CLI bridge (`claude` / `codex` / custom command / webhook) and a token-authenticated HTTP API.
- **Loop-safe by design:** ignores code blocks, blockquotes, `[no-ping]`, and leading author headers while still letting one assistant hand off to another.

## Architecture

```mermaid
flowchart LR
  User["Human / Coding Agent\n(GetBB Thread)"]
  Plugin["assistant-mentions\n(GetBB Server Plugin)"]
  DB[("Plugin SQLite\nclaims table")]
  Bridge["External Bridge\n(examples/minimal-bridge or yours)"]
  Ext["External Assistant\n(Claude Code / Codex / Duet / Dots / Grok / custom bot)"]

  User -- "@alias or composer chip" --> Plugin
  Plugin -- "INSERT OR IGNORE claim\n(+ #msg=seq permalink)" --> DB
  Bridge -- "GET /claims (x-bb-plugin-token)" --> Plugin
  Bridge -- "GET /thread (recent context)" --> Plugin
  Bridge -- "Mention + context" --> Ext
  Ext -- "Reply text" --> Bridge
  Bridge -- "POST /reply (with replyHeader)" --> Plugin
  Plugin -- "bb.sdk.threads.send +\nmark replied_at" --> User
```

## Manual Setup from Source

**Prerequisites:** a running GetBB server (`bb >= 0.51`) and Node.js 22+.

```bash
git clone https://github.com/developerisnow/bb-plugin-assistant-mentions.git
cd bb-plugin-assistant-mentions
bb plugin install . --yes
```

Configure `publicUrl`, `mentionLabel`, and `assistants` via `bb plugin config assistant-mentions set ...`, run `bb plugin reload assistant-mentions`, and verify with `bb assistant-mentions assistants`. See [`examples/minimal-bridge/README.md`](./examples/minimal-bridge/README.md) for all bridge options.

## What It Does (and Intentionally Does Not Do)

**Included:**
- Composer `@` autocomplete menu (`bb.ui.registerMentionProvider`) matching assistant `id`, `name`, `aliases`, `description`, and `mentionLabel` (type `@assistant` to browse all configured assistants).
- Dual mention capture: coding-agent outputs (`thread.idle` with `#msg=<seq>` permalink) and human/dispatched messages (`message.dispatch`, strictly fail-open `{ action: "proceed" }`).
- Durable, deduplicated SQLite claims (`INSERT OR IGNORE`) with `repliedAt` and `replySeq` tracking.
- Anti-loop protection: ignores fenced code blocks, inline code, `>` blockquotes, `[no-ping]` / `[no-relay]`, and leading self-echo headers (`[from:<id>]`, `[reply:<id>]`, `[by:<id>]`, localized `[от <name/alias>]`, or custom `replyHeader`).
- Cross-assistant handoff: `[From: Codex] Checked @Codex item, handing off to @Duet` suppresses self-echo for `codex` while still creating a claim for `duet`.
- Token-authenticated HTTP API (`x-bb-plugin-token`) and CLI commands (`assistants`, `list`, `check`).
- Bundled agent skills (`skills/assistant-mentions/SKILL.md` and `skills/assistant-mentions-setup/SKILL.md`).
- Minimal zero-dependency bridge and local service manager (`examples/minimal-bridge/`).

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
