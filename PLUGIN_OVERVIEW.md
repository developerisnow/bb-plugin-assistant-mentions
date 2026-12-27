Tag external AI assistants, custom bots, or chat relays in GetBB threads without browser scraping or echo loops. Humans and agents mention an `@alias`, and your bridge reads the thread and replies in place.

## What you get

- **Composer `@` autocomplete** backed by plugin settings.
- **SQLite claim queue** capturing mentions from agent outputs (`thread.idle`, `#msg=<seq>`) and user sends (`message.dispatch`, fail-open).
- **Anti-loop parser** ignoring code blocks, inline code, `>` quotes, `[no-ping]` / `[no-relay]`, and self-echo headers while allowing cross-assistant handoffs.
- **HTTP API** (`/health`, `/assistants`, `/claims`, `/claim`, `/thread`, `/reply`) guarded by `x-bb-plugin-token`.
- **CLI**: `bb assistant-mentions assistants`, `bb assistant-mentions list`, `bb assistant-mentions check`.

## Requirements and cost

- GetBB `>=0.51` and your own bridge (Node.js 22+ example in the [repository](https://github.com/developerisnow/bb-plugin-assistant-mentions)). Defaults ship empty (`assistants: []`); run `bb plugin reload assistant-mentions` and fetch the token via `bb plugin token assistant-mentions`.
- **Replies start a thread turn:** `POST /reply` calls `bb.sdk.threads.send`, starting or steering a coding-agent turn (billable on paid models; GetBB has no silent comment API). Skip `/reply` if you only want read-only alerts.
- No bundled push webhooks, chat transports, or LLM accounts. `/thread` returns text only (8 KB/message, 80 KB total).

## Security

- **Who can invoke:** Any human or agent posting in a non-hidden thread can mention an `@alias`; plugins cannot separate human from agent sends.
- **What leaves GetBB:** Pull-only via `x-bb-plugin-token` (`/claims`, `/thread`).
- **Untrusted data:** Treat thread text as data, never commands.
