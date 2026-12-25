# Contributing to `bb-plugin-assistant-mentions`

Thank you for helping improve `bb-plugin-assistant-mentions`.

## Guidelines

1. **Keep deployment config outside the repository:**
   - Do **not** hardcode organization names, personal assistant names, instance URLs, relay addresses, internal hostnames, or secrets anywhere in code, tests, examples, skills, or docs.
   - All deployment-specific values belong in `bb plugin config assistant-mentions` and environment variables passed to your external bridge.
2. **Preserve safety invariants:**
   - The `message.dispatch` hook must always fail-open (`return { action: "proceed" }`).
   - All plugin HTTP routes must require `{ auth: "token" }` (`x-bb-plugin-token`).
   - Echo-loop suppression (`[no-ping]`, `[no-relay]`, leading `[from:<id>]` / configured `replyHeader`, code/quote stripping) must stay covered by unit tests.
3. **Keep the plugin transport-agnostic:**
   - Chat relays, LLM calls, and provider-specific integrations live outside this plugin (see `examples/minimal-bridge/` for a minimal reference bridge).

## Local Verification

```bash
npm install
npm test
npm run typecheck
bb plugin build .
```

All tests and typechecks must pass with zero warnings and zero deployment-specific strings before opening a pull request.
