import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  assertLocalhostUrl, buildAssistantPrompt, createCliAgentResponder, redactSecret,
} from "./agent-responder.mjs";
import { createBridge } from "./bridge.mjs";
import { getServiceStatus, installService, startService, stopService, uninstallService } from "./service.mjs";

function startMockServer(handler) {
  return new Promise((resolvePromise) => {
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const out = await handler({
        method: req.method,
        url: new URL(req.url, "http://127.0.0.1"),
        headers: req.headers,
        body: body ? JSON.parse(body) : null,
      });
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
    server.listen(0, "127.0.0.1", () => {
      resolvePromise({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test("createBridge rejects missing token and non-localhost URLs by default", () => {
  assert.throws(() => createBridge({ bbUrl: "http://127.0.0.1:38886", token: "" }), /BB_PLUGIN_TOKEN/);
  assert.throws(() => assertLocalhostUrl("https://bb.example.com"), /non-localhost/i);
  assert.equal(assertLocalhostUrl("http://127.0.0.1:38886/"), "http://127.0.0.1:38886");
  assert.equal(assertLocalhostUrl("http://localhost:38886"), "http://localhost:38886");
  assert.equal(assertLocalhostUrl("https://bb.example.com/", true), "https://bb.example.com");
});

test("bridge polls open claims, reads thread context, posts reply, and deduplicates across restarts", async () => {
  const token = "tok_test_example_only";
  const replies = [];
  const claims = [
    {
      id: "clm_already_done", recipientId: "reviewer", matchedAlias: "@External-Reviewer",
      threadId: "thr_demo1", threadTitle: "Demo Thread", snippet: "Already answered",
      createdAt: "2026-12-25T10:00:00.000Z", repliedAt: "2026-12-25T10:00:05.000Z", replySeq: 2,
    },
    {
      id: "clm_open_1", recipientId: "reviewer", matchedAlias: "@External-Reviewer",
      threadId: "thr_demo1", threadTitle: "Demo Thread", snippet: "Please review this pull request @External-Reviewer",
      createdAt: "2026-12-25T10:01:00.000Z", repliedAt: null, replySeq: null,
    },
  ];

  const { server, url } = await startMockServer(({ method, url: reqUrl, headers, body }) => {
    if (headers["x-bb-plugin-token"] !== token) return { status: 401, body: { ok: false, error: "unauthorized" } };
    if (method === "GET" && reqUrl.pathname.endsWith("/claims")) return { body: { ok: true, claims } };
    if (method === "GET" && reqUrl.pathname.endsWith("/thread")) {
      return {
        body: {
          ok: true,
          thread: { id: "thr_demo1", title: "Demo Thread" },
          messages: [{ seq: 1, role: "user", text: "Please review this pull request @External-Reviewer" }],
        },
      };
    }
    if (method === "POST" && reqUrl.pathname.endsWith("/reply")) {
      replies.push(body);
      claims[1].repliedAt = "2026-12-25T10:01:02.000Z";
      claims[1].replySeq = 3;
      return { body: { ok: true, threadId: body.threadId, assistant: body.assistant, header: "[From: Reviewer]", delivery: "sent", messageSequence: 3, markedClaims: 1 } };
    }
    return { status: 404, body: { ok: false, error: "not_found" } };
  });

  const dir = mkdtempSync(join(tmpdir(), "bb-bridge-test-"));
  const stateFile = join(dir, "state.json");
  const tokenFile = join(dir, "tok.secret");
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  try {
    const logs = [];
    const bridge1 = createBridge({ bbUrl: url, tokenFile, assistantId: "reviewer", stateFile, log: (l) => logs.push(l) });
    assert.equal((await bridge1.pollOnce()).processed.length, 1);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].claimId, "clm_open_1");
    assert.equal(logs.some((l) => l.includes(token)), false);

    const bridge2 = createBridge({ bbUrl: url, tokenFile, assistantId: "reviewer", stateFile, log: () => {} });
    assert.equal((await bridge2.pollOnce()).processed.length, 0);
    assert.equal(replies.length, 1);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge supports BRIDGE_WEBHOOK_URL and redacts leaked token from reply text", async () => {
  const token = "tok_secret_never_echo_999";
  const webhookCalls = [];
  const replies = [];
  const webhook = await startMockServer(({ body }) => {
    webhookCalls.push(body);
    return { body: { text: `LGTM (do not leak ${token}).` } };
  });
  const bb = await startMockServer(({ method, url: reqUrl, headers, body }) => {
    if (headers["x-bb-plugin-token"] !== token) return { status: 401, body: { ok: false, error: "unauthorized" } };
    if (method === "GET" && reqUrl.pathname.endsWith("/claims")) {
      return {
        body: {
          ok: true,
          claims: [{
            id: "clm_wh_1", recipientId: "reviewer", matchedAlias: "@Reviewer", threadId: "thr_wh1",
            threadTitle: "Webhook Test", snippet: "Check @Reviewer", createdAt: "2026-12-25T10:05:00.000Z", repliedAt: null, replySeq: null,
          }],
        },
      };
    }
    if (method === "GET" && reqUrl.pathname.endsWith("/thread")) {
      return { body: { ok: true, thread: { id: "thr_wh1", title: "Webhook Test" }, messages: [] } };
    }
    if (method === "POST" && reqUrl.pathname.endsWith("/reply")) {
      replies.push(body);
      return { body: { ok: true, delivery: "sent", messageSequence: 2, markedClaims: 1 } };
    }
    return { status: 404, body: { ok: false, error: "not_found" } };
  });

  try {
    const bridge = createBridge({ bbUrl: bb.url, token, assistantId: "reviewer", webhookUrl: webhook.url, log: () => {} });
    assert.equal((await bridge.pollOnce()).processed.length, 1);
    assert.equal(webhookCalls.length, 1);
    assert.equal(replies[0].text.includes(token), false);
    assert.match(replies[0].text, /\[REDACTED_TOKEN\]/);
    assert.equal(redactSecret(`abc ${token} def`, token), "abc [REDACTED_TOKEN] def");
  } finally {
    webhook.server.close();
    bb.server.close();
  }
});

test("createCliAgentResponder invokes claude and codex with safe read-only args and strips CLAUDECODE env", async () => {
  const calls = [];
  function fakeSpawn(cmd, args, opts) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    let stdinData = "";
    child.stdin.on("data", (c) => { stdinData += c.toString("utf8"); });
    child.stdin.on("end", () => {
      calls.push({ cmd, args, env: opts.env, cwd: opts.cwd, stdinData });
      const outIdx = args.indexOf("-o");
      if (outIdx !== -1 && args[outIdx + 1]) writeFileSync(args[outIdx + 1], "Codex clean file reply", "utf8");
      else child.stdout.write("Claude clean stdout reply\n");
      child.stdout.end();
      child.stderr.end();
      child.emit("close", 0);
    });
    return child;
  }

  const prev = process.env.CLAUDECODE;
  const prevOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDECODE = "1";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "oauth_test_preserve";
  try {
    const claim = { id: "clm_1", threadId: "thr_1", threadTitle: "Review", matchedAlias: "@Claude", snippet: "Check" };
    assert.match(buildAssistantPrompt({ claim, thread: { title: "Review" }, messages: [], assistantId: "claude" }), /<thread_context>/);

    const r1 = await createCliAgentResponder({ agent: "claude", assistantId: "claude", binPath: "/usr/local/bin/claude", spawnImpl: fakeSpawn })({ claim, thread: { title: "Review" }, messages: [] });
    assert.equal(r1, "Claude clean stdout reply");
    assert.deepEqual(calls[0].args, ["-p", "--output-format", "text", "--no-session-persistence", "--tools", ""]);
    assert.equal("CLAUDECODE" in calls[0].env, false);
    assert.equal(calls[0].env.CLAUDE_CODE_OAUTH_TOKEN, "oauth_test_preserve");

    const r2 = await createCliAgentResponder({ agent: "codex", assistantId: "codex", binPath: "/usr/local/bin/codex", spawnImpl: fakeSpawn })({ claim, thread: { title: "Review" }, messages: [] });
    assert.equal(r2, "Codex clean file reply");
    assert.equal(calls[1].args[0], "exec");
    assert.ok(calls[1].args.includes("read-only"));
    assert.match(String(calls[1].cwd || ""), /bb-am-codex-/);
    assert.notEqual(calls[1].cwd, process.cwd());
  } finally {
    if (prev === undefined) delete process.env.CLAUDECODE;
    else process.env.CLAUDECODE = prev;
    if (prevOauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevOauth;
  }
});

test("service.mjs installs, checks status, stops, and uninstalls detached bridge without leaking token", async () => {
  const token = "tok_service_secret_12345";
  const bb = await startMockServer(({ method, url: reqUrl, headers }) => {
    if (headers["x-bb-plugin-token"] !== token) return { status: 401, body: { ok: false, error: "unauthorized" } };
    if (method === "GET" && reqUrl.pathname.endsWith("/health")) {
      return { body: { ok: true, pluginId: "assistant-mentions", version: "0.6.0", claimsCount: 0 } };
    }
    if (method === "GET" && reqUrl.pathname.endsWith("/claims")) return { body: { ok: true, claims: [] } };
    return { status: 404, body: { ok: false, error: "not_found" } };
  });

  const configDir = mkdtempSync(join(tmpdir(), "bb-svc-test-"));
  try {
    const installed = await installService({
      assistant: "reviewer", agent: "demo", bbUrl: bb.url, token, configDir, serviceMode: "detached", pollIntervalMs: 500,
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.running, true);
    assert.equal(statSync(join(configDir, "reviewer.token")).mode & 0o777, 0o600);
    assert.equal(JSON.stringify(installed).includes(token), false);

    let st = getServiceStatus({ assistant: "reviewer", configDir });
    for (let i = 0; i < 20 && !st.logTail.some((l) => l.includes("[bridge] connected")); i++) {
      await new Promise((r) => setTimeout(r, 150));
      st = getServiceStatus({ assistant: "reviewer", configDir });
    }
    assert.equal(st.running, true);
    assert.equal(st.logTail.some((l) => l.includes("[bridge] connected")), true);
    assert.equal(st.logTail.some((l) => l.includes(token)), false);

    const stopped = stopService({ assistant: "reviewer", configDir });
    assert.equal(stopped.autostartEnabled, false);
    await new Promise((r) => setTimeout(r, 200));
    const afterStop = getServiceStatus({ assistant: "reviewer", configDir });
    assert.equal(afterStop.running, false);
    assert.equal(afterStop.stopped, true);

    const restarted = await startService({ assistant: "reviewer", configDir });
    assert.equal(restarted.ok, true);
    assert.equal(restarted.running, true);
    assert.equal(restarted.stopped, false);

    uninstallService({ assistant: "reviewer", configDir });
    assert.equal(existsSync(join(configDir, "reviewer.token")), false);
    assert.equal(existsSync(join(configDir, "reviewer.env")), false);
  } finally {
    uninstallService({ assistant: "reviewer", configDir });
    bb.server.close();
    rmSync(configDir, { recursive: true, force: true });
  }
});
