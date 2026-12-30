import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBridge } from "./bridge.mjs";
import { renderLaunchdPlist, summarizeFailedClaims } from "./service-helpers.mjs";

function startMockBb(claims, onReply) {
  return new Promise((resolvePromise) => {
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const reqUrl = new URL(req.url, "http://127.0.0.1");
      if (req.headers["x-bb-plugin-token"] !== "tok_retry_secret_999") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname.endsWith("/claims")) {
        const since = reqUrl.searchParams.get("since");
        const filtered = since ? claims.filter((c) => c.createdAt >= since) : claims;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, claims: filtered }));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname.endsWith("/thread")) {
        const id = reqUrl.searchParams.get("id");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, thread: { id, title: `Thread ${id}` }, messages: [] }));
        return;
      }
      if (req.method === "POST" && reqUrl.pathname.endsWith("/reply")) {
        const parsed = body ? JSON.parse(body) : {};
        const out = await onReply(parsed);
        res.writeHead(out.status ?? 200, { "content-type": "application/json" });
        res.end(JSON.stringify(out.body));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    });
    server.listen(0, "127.0.0.1", () => resolvePromise({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test("50 polls with failing responder cap CLI calls at maxAttempts across restarts without blocking neighbor claim", async () => {
  const token = "tok_retry_secret_999";
  const claims = [
    { id: "clm_bad", recipientId: "codex", matchedAlias: "@Codex", threadId: "thr_bad", threadTitle: "Bad", snippet: "Fail me", createdAt: "2026-12-30T07:00:01.000Z", repliedAt: null, replySeq: null },
    { id: "clm_good", recipientId: "codex", matchedAlias: "@Codex", threadId: "thr_good", threadTitle: "Good", snippet: "Answer me", createdAt: "2026-12-30T07:00:02.000Z", repliedAt: null, replySeq: null },
  ];
  const replies = [];
  const bb = await startMockBb(claims, (body) => {
    replies.push(body);
    const hit = claims.find((c) => c.id === body.claimId);
    if (hit) { hit.repliedAt = "2026-12-30T07:00:03.000Z"; hit.replySeq = 2; }
    return { body: { ok: true, delivery: "sent", messageSequence: 2, markedClaims: 1 } };
  });

  const dir = mkdtempSync(join(tmpdir(), "bb-retry-cap-"));
  const stateFile = join(dir, "state.json");
  let clockMs = Date.parse("2026-12-30T07:00:05.000Z");
  const callCounts = { clm_bad: 0, clm_good: 0 };

  const respond = async ({ claim }) => {
    callCounts[claim.id] = (callCounts[claim.id] || 0) + 1;
    if (claim.id === "clm_bad") throw new Error(`codex timed out after 90000ms (${token})`);
    return "Neighbor reply OK";
  };

  try {
    const bridge1 = createBridge({
      bbUrl: bb.url, token, assistantId: "codex", stateFile, respond,
      maxAttempts: 3, retryBaseMs: 5_000, now: () => clockMs, log: () => {},
    });
    for (let i = 0; i < 50; i++) {
      await bridge1.pollOnce();
      clockMs += 10_000;
    }
    assert.equal(callCounts.clm_bad, 3, "Failing claim must stop at maxAttempts=3 across 50 polls");
    assert.equal(callCounts.clm_good, 1, "Neighboring claim must succeed without being blocked");
    assert.equal(replies.length, 1);
    assert.equal(replies[0].claimId, "clm_good");

    // Simulate full bridge restart: exhausted state persists and prevents any further paid CLI calls.
    const bridge2 = createBridge({
      bbUrl: bb.url, token, assistantId: "codex", stateFile, respond,
      maxAttempts: 3, retryBaseMs: 5_000, now: () => clockMs, log: () => {},
    });
    for (let i = 0; i < 10; i++) {
      await bridge2.pollOnce();
      clockMs += 60_000;
    }
    assert.equal(callCounts.clm_bad, 3, "Exhausted claim must stay skipped after restart");

    const summary = summarizeFailedClaims(stateFile, [token]);
    assert.equal(summary.length, 1);
    assert.equal(summary[0].claimId, "clm_bad");
    assert.equal(summary[0].exhausted, true);
    assert.equal(summary[0].attempts, 3);
    assert.match(summary[0].lastError, /timed out/);
    assert.equal(summary[0].lastError.includes(token), false);
  } finally {
    bb.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transient CLI outage recovers once CLI comes back up, even when a newer claim already succeeded", async () => {
  const token = "tok_retry_secret_999";
  const claims = [
    { id: "clm_transient", recipientId: "codex", matchedAlias: "@Codex", threadId: "thr_1", threadTitle: "Recover", snippet: "Ping", createdAt: "2026-12-30T07:01:00.000Z", repliedAt: null, replySeq: null },
    { id: "clm_newer", recipientId: "codex", matchedAlias: "@Codex", threadId: "thr_2", threadTitle: "Newer", snippet: "Ping 2", createdAt: "2026-12-30T07:01:05.000Z", repliedAt: null, replySeq: null },
  ];
  const replies = [];
  const bb = await startMockBb(claims, (body) => {
    replies.push(body);
    const hit = claims.find((c) => c.id === body.claimId);
    if (hit) { hit.repliedAt = "2026-12-30T07:02:00.000Z"; hit.replySeq = replies.length + 1; }
    return { body: { ok: true, delivery: "sent", messageSequence: replies.length + 1, markedClaims: 1 } };
  });

  const dir = mkdtempSync(join(tmpdir(), "bb-retry-recover-"));
  const stateFile = join(dir, "state.json");
  let clockMs = Date.parse("2026-12-30T07:01:10.000Z");
  let transientCalls = 0;

  const respond = async ({ claim }) => {
    if (claim.id === "clm_transient") {
      transientCalls++;
      if (transientCalls < 3) throw new Error("CLI temporarily unavailable");
      return "Recovered after outage";
    }
    return "Newer claim OK";
  };

  try {
    const bridge = createBridge({
      bbUrl: bb.url, token, assistantId: "codex", stateFile, respond,
      maxAttempts: 3, retryBaseMs: 5_000, now: () => clockMs, log: () => {},
    });
    // Poll 1: transient fails attempt 1, newer succeeds immediately.
    await bridge.pollOnce();
    assert.equal(transientCalls, 1);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].claimId, "clm_newer");

    // Poll 2 before backoff (t+2s): must wait, not burn attempt 2.
    clockMs += 2_000;
    await bridge.pollOnce();
    assert.equal(transientCalls, 1);

    // Poll 3 after first backoff (t+5s): fails attempt 2.
    clockMs += 4_000;
    await bridge.pollOnce();
    assert.equal(transientCalls, 2);

    // Poll 4 after second backoff (t+15s): CLI is back -> succeeds!
    clockMs += 16_000;
    await bridge.pollOnce();
    assert.equal(transientCalls, 3);
    assert.equal(replies.length, 2);
    assert.equal(replies[1].claimId, "clm_transient");
    assert.equal(replies[1].text, "Recovered after outage");
    assert.deepEqual(summarizeFailedClaims(stateFile, [token]), []);
  } finally {
    bb.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cached reply text is NOT regenerated when POST /reply fails and retries after restart", async () => {
  const token = "tok_retry_secret_999";
  const claims = [
    { id: "clm_post_fail", recipientId: "claude", matchedAlias: "@Claude", threadId: "thr_p", threadTitle: "PostFail", snippet: "Check", createdAt: "2026-12-30T07:05:00.000Z", repliedAt: null, replySeq: null },
  ];
  let postAttempts = 0;
  let responderCalls = 0;
  const delivered = [];

  const bb = await startMockBb(claims, (body) => {
    postAttempts++;
    if (postAttempts === 1) return { status: 503, body: { ok: false, error: "server_restarting" } };
    delivered.push(body);
    claims[0].repliedAt = "2026-12-30T07:05:20.000Z";
    claims[0].replySeq = 5;
    return { body: { ok: true, delivery: "sent", messageSequence: 5, markedClaims: 1 } };
  });

  const dir = mkdtempSync(join(tmpdir(), "bb-retry-cache-"));
  const stateFile = join(dir, "state.json");
  let clockMs = Date.parse("2026-12-30T07:05:01.000Z");
  const respond = async () => {
    responderCalls++;
    return "Generated once from paid CLI";
  };

  try {
    const bridge1 = createBridge({
      bbUrl: bb.url, token, assistantId: "claude", stateFile, respond,
      maxAttempts: 3, retryBaseMs: 5_000, now: () => clockMs, log: () => {},
    });
    await bridge1.pollOnce();
    assert.equal(responderCalls, 1);
    assert.equal(postAttempts, 1);
    assert.equal(summarizeFailedClaims(stateFile, [token])[0].hasCachedReply, true);

    // Restart bridge after backoff: POST /reply retries using cached reply with 0 extra CLI calls.
    clockMs += 6_000;
    const bridge2 = createBridge({
      bbUrl: bb.url, token, assistantId: "claude", stateFile, respond,
      maxAttempts: 3, retryBaseMs: 5_000, now: () => clockMs, log: () => {},
    });
    await bridge2.pollOnce();
    assert.equal(responderCalls, 1, "Paid CLI must NOT be called a second time when reply was already generated");
    assert.equal(postAttempts, 2);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].text, "Generated once from paid CLI");
    assert.deepEqual(summarizeFailedClaims(stateFile, [token]), []);
  } finally {
    bb.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderLaunchdPlist toggles RunAtLoad and KeepAlive cleanly for reboot-safe stop/start", () => {
  const enabledXml = renderLaunchdPlist({
    label: "io.getbb.assistant-mentions.claude", nodeBin: "/opt/homebrew/bin/node",
    bridgeScript: "/tmp/bridge.mjs", envVars: { PATH: "/usr/bin", BRIDGE_ENV_FILE: "/tmp/claude.env" },
    logFile: "/tmp/claude.log", enabled: true,
  });
  assert.match(enabledXml, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(enabledXml, /<key>KeepAlive<\/key><true\/>/);

  const disabledXml = renderLaunchdPlist({
    label: "io.getbb.assistant-mentions.claude", nodeBin: "/opt/homebrew/bin/node",
    bridgeScript: "/tmp/bridge.mjs", envVars: { PATH: "/usr/bin", BRIDGE_ENV_FILE: "/tmp/claude.env" },
    logFile: "/tmp/claude.log", enabled: false,
  });
  assert.match(disabledXml, /<key>RunAtLoad<\/key><false\/>/);
  assert.match(disabledXml, /<key>KeepAlive<\/key><false\/>/);
});
