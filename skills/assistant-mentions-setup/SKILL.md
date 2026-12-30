---
name: assistant-mentions-setup
description: Guided setup for bb-plugin-assistant-mentions — asks one question (who to summon), configures the plugin, starts the local localhost-only bridge as a service, and verifies the first assistant reply right in the thread.
---

# Assistant Mentions — Guided Setup

Follow this runbook when the user asks you to set up `bb-plugin-assistant-mentions` and bring them to the first assistant reply in this thread.

## 0. Honest Disclosures (Always Include in Your First Reply)

Include these four facts concisely in your **first reply** together with the single question below (do not skip them):

1. **Token cost:** Every reply from an external assistant calls `bb.sdk.threads.send`, which starts (or steers) a coding-agent turn in this thread and spends tokens. Using a local `claude` or `codex` CLI as the summoned assistant also consumes its own tokens/quota.
2. **Localhost only:** The built-in bridge talks only to local GetBB (`127.0.0.1` / `localhost`) and opens no external ports. Voice assistants are not included yet (they require external exposure).
3. **Token safety:** Never print `bb plugin token assistant-mentions` into the thread, chat, or logs. Store it only via `service.mjs` in a `0600` local file.
4. **OS support:** Linux (`systemd --user` / background daemon) and macOS (`launchd`) are verified. Windows is not verified yet.

## 1. Locate Plugin Root & Detect Local Agents

Find the installed plugin's `rootDir` (works even if this skill was just installed mid-thread):

```bash
bb plugin list --json
```

Look up the entry with `"id": "assistant-mentions"` and save its `rootDir` as `<PLUGIN_ROOT>`. Then inspect the local environment:

```bash
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" detect
```

This reports:
- `platform` (`linux` / `darwin` / `win32`)
- `serviceMode` (`systemd` / `launchd` / `detached` / `unsupported`)
- `bbUrl` (detected `$BB_SERVER_URL` or `http://127.0.0.1:38886`)
- `agents.claude` and `agents.codex` availability

## 2. Ask Exactly ONE Question

Pick the smart default: **the other local CLI agent already installed** (for example, if this thread runs on Codex and `claude` is installed → default **Claude** (`@Claude`); if this thread runs on Claude Code and `codex` is installed → default **Codex** (`@Codex`); if only one CLI is installed → default that CLI; if neither is installed → offer `demo` dry-run responder or a custom `BRIDGE_WEBHOOK_URL`).

Ask the user **one single plain-text question in your reply** (do not block on interactive question modals):

> Кого звать по `@`? По умолчанию подключу локальный **<Claude / Codex>** (уже установлен). Можно ответить «да», выбрать другой (`claude` / `codex` / `demo`) или дать URL своего вебхука.

*(In English: "Who should `@` summon? By default I will wire your already-installed local `<Claude / Codex>`. Reply 'yes', pick `claude` / `codex` / `demo`, or give a custom webhook URL.")*

**Skip waiting** if the user's original message already chose the assistant or explicitly asked to configure with defaults right away.

## 3. Configure the Plugin (Preserve Existing Assistants)

Read current settings first so you do not wipe previously configured assistants:

```bash
bb plugin config assistant-mentions --json
```

Merge the chosen assistant entry (by `id`, e.g. `"claude"` or `"codex"` or `"reviewer"` for `demo`) into the `assistants` JSON array. Example entries:

- For `claude`:
  `{"id":"claude","name":"Claude","description":"Local Claude CLI assistant","aliases":["Claude","Клод"],"replyHeader":"[From: Claude]"}`
- For `codex`:
  `{"id":"codex","name":"Codex","description":"Local Codex CLI assistant","aliases":["Codex","Кодекс"],"replyHeader":"[From: Codex]"}`
- For `demo`:
  `{"id":"reviewer","name":"External-Reviewer","description":"Local demo responder (no extra LLM call)","aliases":["External-Reviewer","Reviewer"],"replyHeader":"[From: Reviewer]"}`

Apply settings and reload:

```bash
bb plugin config assistant-mentions set publicUrl "<BB_URL>"
bb plugin config assistant-mentions set mentionLabel "External Assistants"
bb plugin config assistant-mentions set assistants '<MERGED_JSON_ARRAY>'
bb plugin reload assistant-mentions
bb assistant-mentions assistants --json
```

Confirm the new assistant appears in `bb assistant-mentions assistants --json`.

## 4. Install & Start the Local Bridge as a Service

Never run `bb plugin token assistant-mentions` into your reply or logs. Let `service.mjs` read the token silently into a `0600` file and start the service:

```bash
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" install \
  --assistant "<ASSISTANT_ID>" \
  --agent "<claude|codex|demo>" \
  --bb-url "<BB_URL>"
```

*(If the user provided a webhook URL instead of a local CLI, pass `--agent demo --webhook-url "<URL>"`.)*

Verify the service is running:

```bash
node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" status --assistant "<ASSISTANT_ID>"
```

Ensure `"running": true` and `logTail` shows `[bridge] connected` with zero token leaks.

## 5. Live Verification: Mention → Reply in This Same Thread

Run a real mention right in this thread so the user sees the reply land live:

1. In your reply message to the user, include one plain-text mention (outside backticks and blockquotes), for example:
   `@Codex — проверка подключения: ответь одной короткой фразой на языке треда без @-упоминаний.`
   *(or `@Claude ...` / `@External-Reviewer ...` matching the configured alias).*
2. When your turn finishes, GetBB triggers `thread.idle`, the plugin writes one SQLite claim, and the local bridge picks it up within ~2 seconds, invokes the configured assistant, and posts `[From: <Name>] ...` directly into this same thread.
3. When the `[From: <Name>]` reply wakes this thread:
   - Run `bb assistant-mentions list --recipient "<ASSISTANT_ID>" --limit 5 --json` and confirm the claim has non-null `repliedAt` and `replySeq`, and that the assistant's own reply created **0** echo claims.
   - Report the verified result to the user without mentioning `@<Alias>` again (wrap examples in backticks like `` `@Codex` `` so you do not start a second ping).
4. If the reply does not arrive or the user asks why it failed, run `service.mjs status --assistant "<ASSISTANT_ID>"` and inspect `logTail` (for example an expired CLI login such as `claude auth login` or `codex login`). Never print the plugin token while troubleshooting.

## 6. Always Give One-Command Stop & Uninstall

Include these exact commands in your final summary (replacing `<PLUGIN_ROOT>` and `<ASSISTANT_ID>` with the actual values):

- **Stop bridge:**
  `node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" stop --assistant "<ASSISTANT_ID>"`
- **Remove bridge service & local token/state, and disable plugin (keeps GetBB plugin data):**
  `node "<PLUGIN_ROOT>/examples/minimal-bridge/service.mjs" uninstall --assistant "<ASSISTANT_ID>" --disable-plugin`
- **Full plugin removal (warning: deletes plugin settings and claims SQLite):**
  `bb plugin remove assistant-mentions`
