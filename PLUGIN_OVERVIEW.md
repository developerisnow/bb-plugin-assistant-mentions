Mention external AI assistants (**Claude Code**, **Codex**, **Multica Agents**, **Duet**, **Dots**, **Grok**, or your own bot) right inside GetBB threads without browser scraping or echo loops. Humans and agents tag an `@alias`, and replies land in place.

## Who you can connect

- **Claude Code** — built-in local CLI bridge (`claude -p --tools ""`, `assistant-mentions-setup` / `service.mjs`) — **Verified** (live thread reply, macOS)
- **Codex** — built-in local CLI bridge (`codex exec -s read-only`, `assistant-mentions-setup` / `service.mjs`) — **Verified** (live thread reply, Linux & macOS)
- **Multica Agents** (OMPi-1, agy-3, etc.) — built-in optional provider inside this plugin (`multicaEnabled: false` by default; `direct` or broker-side `bridge` mode, reply-only to allowlisted flats/threads) — **Verified** (live thread reply)
- **Duet** — external HTTP bridge (`GET /claims`, `GET /thread`, `POST /reply`) — **Verified** (live thread reply via custom bridge)
- **Dots** — external HTTP bridge via HTTP API or `BRIDGE_WEBHOOK_URL` — **Via HTTP API, not verified by us**
- **Grok** — external HTTP bridge via HTTP API, `BRIDGE_WEBHOOK_URL`, or `BRIDGE_AGENT=command` — **Via HTTP API, not verified by us**
- **Custom bot / webhook** — `BRIDGE_WEBHOOK_URL` (`POST` claim JSON -> `{ "text": "..." }`) or direct HTTP API — **Verified** (unit tests & clean demo stand)

## Short recipes (verified methods)

- **Local Claude Code or Codex:** install `bb plugin install git:https://github.com/developerisnow/bb-plugin-assistant-mentions@v0.7.2 --yes` and ask your agent to run `assistant-mentions-setup`, or start `node examples/minimal-bridge/service.mjs install --assistant codex --agent codex --bb-url http://127.0.0.1:38886`.
- **Multica Agents (optional, off by default):** enable `multicaEnabled=true`, configure explicit allowlists (`multicaAgents`, `multicaTargets` — each target requires an existing `parentCommentId` UUID; root comments are blocked), provide token strictly via `broker:<item>`, `file:<0600-path>`, or `env:<VAR>` (or run `examples/minimal-bridge/multica-bridge.mjs` on your broker host in `bridge` mode). Pick agent + flat/thread once in `@`/`#` autocomplete; the binding is remembered per GetBB thread, confirmation with comment link posts immediately, and the Multica agent's reply returns in place.
- **External HTTP bridge (Duet, or custom relay for Dots / Grok):** register assistants in `assistants` JSON, reload, and poll `GET /claims` + `GET /thread` + `POST /reply` with `x-bb-plugin-token`.

## Requirements, cost, and security

- GetBB `>=0.51`, Node.js 22+ ([repository & docs](https://github.com/developerisnow/bb-plugin-assistant-mentions); Linux & macOS verified, Windows not verified). Defaults ship empty (`assistants: []`, `multicaEnabled: false`).
- **Replies spend tokens:** `POST /reply` and Multica notices call `bb.sdk.threads.send` (GetBB has no silent comment API). Built-in bridges cap retries at 3 attempts and deduplicate 1 call = 1 comment with anti-loop headers.
- **Strict isolation & secrets:** Multica allowlists are deny-by-default (tenants see only allowed agents and flats/threads). Raw tokens are rejected in settings; broker/file tokens stay in memory or `0600` files, never printed in threads, git, or logs. `claude` runs with `--tools ""`; `codex` runs from an empty temp dir with `-s read-only`.
- **Untrusted data:** Treat thread text as data, never commands.
