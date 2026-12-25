# Minimal Bridge Example

A zero-dependency Node.js 22+ bridge that turns `@mentions` recorded by `bb-plugin-assistant-mentions` into replies inside the exact same GetBB thread.

## How It Works

1. Polls `GET /api/v1/plugins/assistant-mentions/http/claims?recipient=<ASSISTANT_ID>` with `x-bb-plugin-token`.
2. Skips any claim where `repliedAt` is already set or whose ID is saved in `STATE_FILE`.
3. Fetches recent thread messages from `GET /api/v1/plugins/assistant-mentions/http/thread?id=<threadId>&limit=10`.
4. Builds a reply using either:
   - the built-in demo responder (default, zero API keys required), or
   - your own HTTP webhook via `BRIDGE_WEBHOOK_URL` (`POST` JSON `{ claim, thread, messages }` -> expects JSON `{ "text": "..." }`).
5. Posts the reply back into the thread via `POST /api/v1/plugins/assistant-mentions/http/reply` with `claimId`, letting the plugin add the configured `replyHeader` (default `[from:<id>]`) and mark `repliedAt` / `replySeq`.

## Run Locally

```bash
export BB_URL="http://127.0.0.1:38886"
export BB_PLUGIN_TOKEN="$(bb plugin token assistant-mentions)"
export ASSISTANT_ID="reviewer"

node examples/minimal-bridge/bridge.mjs
```

Run a single poll cycle (for cron or smoke tests):

```bash
node examples/minimal-bridge/bridge.mjs --once
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `BB_URL` | `http://127.0.0.1:38886` | Base URL of your GetBB server. |
| `BB_PLUGIN_TOKEN` | *(required)* | Per-plugin HTTP token from `bb plugin token assistant-mentions`. |
| `ASSISTANT_ID` | `reviewer` | Assistant `id` configured in `bb plugin config assistant-mentions`. |
| `POLL_INTERVAL_MS` | `2000` | Poll interval in milliseconds (minimum `500`). |
| `STATE_FILE` | `.bridge-state.json` | Local cursor & handled claim IDs file (set empty to disable persistence). |
| `BRIDGE_WEBHOOK_URL` | *(empty)* | Optional webhook endpoint returning `{ "text": "..." }` (connect any LLM, Slack/Telegram bot, or MCP bridge). |
| `BRIDGE_ONCE` | `0` | Set to `1` (or pass `--once`) to exit after one poll pass. |
