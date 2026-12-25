import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createBridge } from "./bridge.mjs";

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
      const addr = server.address();
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("createBridge rejects missing token without leaking secrets", () => {
  assert.throws(() => createBridge({ bbUrl: "http://127.0.0.1:38886", token: "" }), /BB_PLUGIN_TOKEN/);
});

test("bridge polls open claims, reads thread context, posts reply, and deduplicates across restarts", async () => {
  const token = "tok_test_example_only";
  const replies = [];
  const claims = [
    {
      id: "clm_already_done",
      recipientId: "reviewer",
      matchedAlias: "@External-Reviewer",
      threadId: "thr_demo1",
      threadTitle: "Demo Thread",
      snippet: "Already answered",
      createdAt: "2026-12-25T10:00:00.000Z",
      repliedAt: "2026-12-25T10:00:05.000Z",
      replySeq: 2,
    },
    {
      id: "clm_open_1",
      recipientId: "reviewer",
      matchedAlias: "@External-Reviewer",
      threadId: "thr_demo1",
      threadTitle: "Demo Thread",
      snippet: "Please review this pull request @External-Reviewer",
      createdAt: "2026-12-25T10:01:00.000Z",
      repliedAt: null,
      replySeq: null,
    },
  ];

  const { server, url } = await startMockServer(({ method, url: reqUrl, headers, body }) => {
    if (headers["x-bb-plugin-token"] !== token) {
      return { status: 401, body: { ok: false, error: "unauthorized" } };
    }
    if (method === "GET" && reqUrl.pathname.endsWith("/claims")) {
      return { body: { ok: true, claims } };
    }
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
      return {
        body: {
          ok: true,
          threadId: body.threadId,
          assistant: body.assistant,
          header: "[From: Reviewer]",
          delivery: "sent",
          messageSequence: 3,
          markedClaims: 1,
        },
      };
    }
    return { status: 404, body: { ok: false, error: "not_found" } };
  });

  const dir = mkdtempSync(join(tmpdir(), "bb-bridge-test-"));
  const stateFile = join(dir, "state.json");
  try {
    const logs = [];
    const bridge1 = createBridge({ bbUrl: url, token, assistantId: "reviewer", stateFile, log: (l) => logs.push(l) });
    const first = await bridge1.pollOnce();
    assert.equal(first.processed.length, 1);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].threadId, "thr_demo1");
    assert.equal(replies[0].assistant, "reviewer");
    assert.equal(replies[0].claimId, "clm_open_1");
    assert.match(replies[0].text, /clm_open_1/);
    assert.equal(logs.some((l) => l.includes(token)), false);

    // Fresh bridge instance reading persisted stateFile must not double-reply.
    const bridge2 = createBridge({ bbUrl: url, token, assistantId: "reviewer", stateFile, log: () => {} });
    const second = await bridge2.pollOnce();
    assert.equal(second.processed.length, 0);
    assert.equal(replies.length, 1);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge supports BRIDGE_WEBHOOK_URL for external LLM or bot responders", async () => {
  const token = "tok_test_webhook";
  const webhookCalls = [];
  const replies = [];

  const webhook = await startMockServer(({ body }) => {
    webhookCalls.push(body);
    return { body: { text: "LGTM from external webhook." } };
  });

  const bb = await startMockServer(({ method, url: reqUrl, headers, body }) => {
    if (headers["x-bb-plugin-token"] !== token) return { status: 401, body: { ok: false, error: "unauthorized" } };
    if (method === "GET" && reqUrl.pathname.endsWith("/claims")) {
      return {
        body: {
          ok: true,
          claims: [
            {
              id: "clm_wh_1",
              recipientId: "reviewer",
              matchedAlias: "@Reviewer",
              threadId: "thr_wh1",
              threadTitle: "Webhook Test",
              snippet: "Check @Reviewer",
              createdAt: "2026-12-25T10:05:00.000Z",
              repliedAt: null,
              replySeq: null,
            },
          ],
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
    const bridge = createBridge({
      bbUrl: bb.url,
      token,
      assistantId: "reviewer",
      webhookUrl: webhook.url,
      log: () => {},
    });
    const res = await bridge.pollOnce();
    assert.equal(res.processed.length, 1);
    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0].claim.id, "clm_wh_1");
    assert.equal(replies[0].text, "LGTM from external webhook.");
  } finally {
    webhook.server.close();
    bb.server.close();
  }
});
