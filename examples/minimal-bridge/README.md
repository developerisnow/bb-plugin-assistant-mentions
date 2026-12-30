# Minimal Bridge & Local Service

A zero-dependency Node.js 22+ bridge that turns `@mentions` recorded by `bb-plugin-assistant-mentions` into replies inside the exact same GetBB thread — using a locally installed `claude` or `codex` CLI, a custom command, an HTTP webhook, or a dry-run demo responder.

## Security & Reliability Defaults

- **Localhost only by default:** `bridge.mjs` refuses non-localhost `BB_URL` hosts unless `BRIDGE_ALLOW_REMOTE=1` is explicitly set.
- **Stored credentials (`0600`):** `service.mjs install` reads `bb plugin token assistant-mentions` silently into `<configDir>/<id>.token` (`0600`) and writes `<configDir>/<id>.env` (`0600`). When installing a `claude` bridge while `CLAUDE_CODE_OAUTH_TOKEN` is set in your shell, `service.mjs` also copies `CLAUDE_CODE_OAUTH_TOKEN` into `<configDir>/<id>.env` (`0600`) so the background service can authenticate (never into `launchd` plists, stdout, stderr, or logs).
- **CLI filesystem access:** `claude` runs with `--tools ""` (built-in tools disabled). `codex` runs from an empty temporary directory with `-s read-only`, which blocks file writes, but read-only mode can still read files on disk accessible to your OS user.
- **Bounded retries & cached replies:** Failed claims retry up to `BRIDGE_MAX_ATTEMPTS` (`3` by default) with exponential backoff persisted in `STATE_FILE` across restarts. If reply generation succeeded before `POST /reply` failed, the generated reply is cached so retries do not re-invoke the paid CLI. Neighboring claims continue unblocked, and failure reasons appear in `service.mjs status`.

## One-Command Service Lifecycle (Linux & macOS)

```bash
# 1. Inspect OS, service mode (systemd / launchd / detached), and installed CLIs
node examples/minimal-bridge/service.mjs detect

# 2. Install and start as a background service (uses local claude or codex CLI)
node examples/minimal-bridge/service.mjs install --assistant codex --agent codex --bb-url http://127.0.0.1:38886

# 3. Check live status, failed/exhausted claims, and token-free log tail
node examples/minimal-bridge/service.mjs status --assistant codex

# 4. Stop and disable autostart across reboots
node examples/minimal-bridge/service.mjs stop --assistant codex

# 5. Start a stopped bridge again (re-enables autostart)
node examples/minimal-bridge/service.mjs start --assistant codex

# 6. Full uninstall (removes service unit/plist, local token/env/state/log, and disables plugin)
node examples/minimal-bridge/service.mjs uninstall --assistant codex --disable-plugin
```

> Windows service installation is not verified yet.

## Manual Run (Foreground or `--once`)

```bash
export BB_URL="http://127.0.0.1:38886"
export BB_PLUGIN_TOKEN_FILE="$HOME/.bb-assistant-mentions/codex.token"
export ASSISTANT_ID="codex"
export BRIDGE_AGENT="codex"   # claude | codex | command | demo

node examples/minimal-bridge/bridge.mjs --once
```

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `BB_URL` | `http://127.0.0.1:38886` | Base URL of your local GetBB server (`localhost`/`127.0.0.1`/`::1` unless `BRIDGE_ALLOW_REMOTE=1`). |
| `BB_PLUGIN_TOKEN_FILE` | *(recommended)* | Path to a `0600` file holding the token from `bb plugin token assistant-mentions`. |
| `BB_PLUGIN_TOKEN` | *(fallback)* | Per-plugin HTTP token if `BB_PLUGIN_TOKEN_FILE` is not used. |
| `ASSISTANT_ID` | `reviewer` | Assistant `id` configured in `bb plugin config assistant-mentions`. |
| `BRIDGE_AGENT` | `demo` | Responder mode: `claude`, `codex`, `command`, or `demo`. |
| `BRIDGE_AGENT_BIN` | *(auto)* | Optional explicit path to `claude` or `codex` binary. |
| `BRIDGE_AGENT_CMD` | *(empty)* | Shell command reading prompt on stdin and writing reply to stdout (when `BRIDGE_AGENT=command`). |
| `BRIDGE_AGENT_TIMEOUT_MS` | `90000` | Subprocess timeout in milliseconds for CLI responders. |
| `BRIDGE_MAX_ATTEMPTS` | `3` | Maximum attempts (`1..10`) per failing claim before marking exhausted. |
| `BRIDGE_RETRY_BASE_MS` | `5000` | Initial retry backoff delay in milliseconds (multiplies by 3 per attempt, capped at 5 min). |
| `BRIDGE_WEBHOOK_URL` | *(empty)* | Optional HTTP endpoint returning `{ "text": "..." }` (takes precedence over `BRIDGE_AGENT`). |
| `BRIDGE_ALLOW_REMOTE` | `0` | Set to `1` only if intentionally connecting to a non-localhost GetBB URL. |
| `POLL_INTERVAL_MS` | `2000` | Poll interval in milliseconds (minimum `500`). |
| `STATE_FILE` | `.bridge-state.json` | Local cursor, handled IDs, and persisted retry/cached-reply state. |
| `BRIDGE_ONCE` | `0` | Set to `1` (or pass `--once`) to exit after one poll pass. |
