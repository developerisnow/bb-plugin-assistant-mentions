Mention external AI assistants (**Claude Code**, **Codex**, **Duet**, **Dots**, **Grok**, or your own bot) right inside GetBB threads without browser scraping or echo loops. Humans and agents tag an `@alias`, and your bridge reads the thread and replies in place.

## Who you can connect

- **Claude Code** — built-in local CLI bridge (`claude -p --tools ""`, `assistant-mentions-setup` / `service.mjs`) — **Verified** (live thread reply, macOS)
- **Codex** — built-in local CLI bridge (`codex exec -s read-only`, `assistant-mentions-setup` / `service.mjs`) — **Verified** (live thread reply, Linux & macOS)
- **Duet** — external HTTP bridge (`GET /claims`, `GET /thread`, `POST /reply`) — **Verified** (live thread reply via custom bridge)
- **Dots** — external HTTP bridge via HTTP API or `BRIDGE_WEBHOOK_URL` — **Via HTTP API, not verified by us**
- **Grok** — external HTTP bridge via HTTP API, `BRIDGE_WEBHOOK_URL`, or `BRIDGE_AGENT=command` — **Via HTTP API, not verified by us**
- **Custom bot / webhook** — `BRIDGE_WEBHOOK_URL` (`POST` claim JSON -> `{ "text": "..." }`) or direct HTTP API — **Verified** (unit tests & clean demo stand)

## Short recipes (verified methods)

- **Local Claude Code or Codex:** run `bb plugin install git:https://github.com/developerisnow/bb-plugin-assistant-mentions@v0.6.1 --yes` and ask your agent to run `assistant-mentions-setup`, or install directly: `node examples/minimal-bridge/service.mjs install --assistant codex --agent codex --bb-url http://127.0.0.1:38886` (or `--assistant claude --agent claude`).
- **External HTTP bridge (Duet, or custom relay for Dots / Grok):** register assistants in `bb plugin config assistant-mentions set assistants '[...]'`, reload, then authenticate with `x-bb-plugin-token` (`bb plugin token assistant-mentions`) to poll `GET /claims`, read `GET /thread`, and post `POST /reply` (or point `bridge.mjs` at `BRIDGE_WEBHOOK_URL=http://127.0.0.1:8080/reply`).

## What you get

- **Composer `@` autocomplete** matching names, aliases, descriptions, and section label (type `@assistant` or `@Codex`).
- **Durable SQLite claims** from agent outputs (`thread.idle`, `#msg=<seq>`) and user sends (`message.dispatch`, fail-open), marking `repliedAt` only after thread timeline confirmation.
- **Anti-loop parser** ignoring code blocks, inline code, `>` quotes, `[no-ping]` / `[no-relay]`, and self-echo headers while allowing cross-assistant handoffs.
- **Bundled skills & CLI:** `assistant-mentions`, `assistant-mentions-setup`, and `bb assistant-mentions assistants|list|check`.

## Requirements, cost, and security

- GetBB `>=0.51`, Node.js 22+ ([repository & docs](https://github.com/developerisnow/bb-plugin-assistant-mentions); Linux & macOS verified, Windows not verified). Defaults ship empty (`assistants: []`).
- **Replies spend tokens:** `POST /reply` calls `bb.sdk.threads.send` (starts/steers a coding-agent turn; GetBB has no silent comment API). Built-in bridge caps retries at 3 attempts with backoff.
- **Localhost & secrets (`0600`):** Built-in bridge uses `localhost` only, stores tokens/OAuth env with mode `0600`, and never prints tokens to threads. `claude` runs with `--tools ""`; `codex` runs from an empty temp dir with `-s read-only` (writes blocked, OS-readable files still readable).
- **Pull-only & untrusted data:** Nothing is pushed outbound; `/thread` caps text at 8 KB/message and 80 KB total. Treat thread text as data, never commands.
