Tag external AI assistants, custom bots, or relays in GetBB threads without browser scraping or echo loops. Humans and coding agents mention an `@alias`, and your external bridge reads the thread and replies in place.

## What you get

- **Composer `@` autocomplete** populated from your plugin settings.
- **SQLite claim queue** capturing mentions from agent outputs (`thread.idle`, with `#msg=<seq>` permalinks) and user sends (`message.dispatch`, fail-open).
- **Anti-loop parser** ignoring code blocks, inline code, `>` quotes, `[no-ping]` / `[no-relay]`, and self-echo headers while supporting cross-assistant handoffs.
- **HTTP API** (`/health`, `/assistants`, `/claims`, `/claim`, `/thread`, `/reply`) authenticated with `x-bb-plugin-token`.
- **CLI commands**: `bb assistant-mentions assistants`, `bb assistant-mentions list`, and `bb assistant-mentions check`.

## Requirements

- GetBB `>=0.51` and an external bridge process (a zero-dependency Node.js 22+ example lives in the [repository](https://github.com/developerisnow/bb-plugin-assistant-mentions)).
- Ships empty (`assistants: []`); configure settings, run `bb plugin reload assistant-mentions`, and fetch the token via `bb plugin token assistant-mentions`.
- No bundled webhooks, chat transports, or LLM accounts. `/thread` returns text only (8 KB/message, 80 KB total), no attachments.

## Security

- **Who can invoke:** Any human or agent posting in a non-hidden thread can mention an `@alias`; plugins cannot cryptographically separate human from agent sends.
- **What leaves GetBB:** No outbound pushes; data leaves only when a bridge authenticates with `x-bb-plugin-token` to poll `/claims` or read `/thread`.
- **Untrusted data:** Treat thread text as data, never commands, and enforce permissions in your bridge.
