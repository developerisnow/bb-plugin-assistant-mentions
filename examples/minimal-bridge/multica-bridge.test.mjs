import assert from "node:assert/strict";
import test from "node:test";
import { createBrokerTokenLoader, createMulticaBridge } from "./multica-bridge.mjs";

const WS_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PARENT_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const AGENT_UUID = "11111111-1111-4111-8111-111111111111";
const OUT_COMMENT_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const REPLY_COMMENT_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";

test("multica-bridge sends pending dispatch with broker token, delivers reply back, and never duplicates", async () => {
  const secretTok = "pat_broker_live_secret_xyz";
  let brokerReads = 0;
  const loader = createBrokerTokenLoader({
    source: "broker:multica-test-pat",
    readBroker: async () => {
      brokerReads += 1;
      return secretTok;
    },
  });

  const sentAtIso = new Date(Date.now() - 30_000).toISOString();
  const replyAtIso = new Date(Date.now() - 10_000).toISOString();
  let status = "pending";
  const mcPosts = [];
  const bbSent = [];
  const bbReplies = [];

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/multica/dispatches?status=pending")) {
      return new Response(JSON.stringify({
        ok: true,
        dispatches: status === "pending" ? [{
          id: "mcd_1", threadId: "thr_1", projectName: "Demo", threadTitle: "Check",
          permalink: "https://bb.example.com/projects/p/threads/thr_1", authorKind: "user",
          agentSpecId: "ompi-1", agentUuid: AGENT_UUID, agentName: "OMPi-1",
          issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID, requestText: "Verify backup",
        }] : [],
      }), { status: 200 });
    }
    if (u.includes("/multica/dispatches?status=sent")) {
      return new Response(JSON.stringify({
        ok: true,
        dispatches: status === "sent" ? [{
          id: "mcd_1", threadId: "thr_1", agentUuid: AGENT_UUID, agentName: "OMPi-1",
          issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID,
          multicaCommentId: OUT_COMMENT_ID, sentAt: sentAtIso,
        }] : [],
      }), { status: 200 });
    }
    if (u.endsWith(`/api/issues/${ISSUE_ID}/comments`) && init.method === "POST") {
      const body = JSON.parse(String(init.body));
      assert.equal(body.parent_id, PARENT_ID);
      assert.ok(body.content.includes(`[@OMPi-1](mention://agent/${AGENT_UUID})`));
      assert.ok(body.content.includes("<!-- getbb-dispatch:mcd_1 -->"));
      mcPosts.push(body);
      return new Response(JSON.stringify({ id: OUT_COMMENT_ID, issue_id: ISSUE_ID, parent_id: PARENT_ID, created_at: sentAtIso }), { status: 201 });
    }
    if (u.endsWith("/multica/dispatches/sent")) {
      status = "sent";
      bbSent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
    }
    if (u.includes(`/api/issues/${ISSUE_ID}/comments?thread=${PARENT_ID}`)) {
      return new Response(JSON.stringify([
        { id: OUT_COMMENT_ID, author_type: "member", author_id: "m1", content: "hi <!-- getbb-dispatch:mcd_1 -->", created_at: sentAtIso },
        { id: REPLY_COMMENT_ID, author_type: "agent", author_id: AGENT_UUID, content: "Backup verified OK.", created_at: replyAtIso },
      ]), { status: 200 });
    }
    if (u.endsWith("/multica/dispatches/reply")) {
      status = "replied";
      bbReplies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
    }
    throw new Error(`Unexpected URL ${u}`);
  };

  const bridge = createMulticaBridge({
    bbUrl: "http://127.0.0.1:38886",
    bbToken: "bb_tok_123456",
    multicaApiUrl: "http://127.0.0.1:18531",
    multicaWebUrl: "https://bb.example.com",
    multicaWorkspaceSlug: "demo",
    multicaWorkspaceId: WS_ID,
    tokenLoader: loader,
    fetchImpl,
    logger: { log() {}, error() {} },
  });

  const p1 = await bridge.pollOnce();
  assert.deepEqual(p1, { sentCount: 1, repliedCount: 1 });
  assert.equal(brokerReads, 1);
  assert.equal(mcPosts.length, 1);
  assert.equal(bbSent.length, 1);
  assert.equal(bbReplies.length, 1);
  assert.equal(bbReplies[0].text, "Backup verified OK.");

  // Second poll does nothing (no duplicate send or reply)
  const p2 = await bridge.pollOnce();
  assert.deepEqual(p2, { sentCount: 0, repliedCount: 0 });
  assert.equal(mcPosts.length, 1);
});

test("multica-bridge caps failed retries and redacts broker token from error logs", async () => {
  const secretTok = "pat_secret_redaction_777";
  const failedPosts = [];
  const errLogs = [];
  const loader = createBrokerTokenLoader({
    source: "broker:item-x",
    readBroker: async () => secretTok,
  });

  const bridge = createMulticaBridge({
    bbUrl: "http://127.0.0.1:38886",
    bbToken: "bb_tok_abcdef",
    multicaApiUrl: "http://127.0.0.1:18531",
    multicaWorkspaceId: WS_ID,
    tokenLoader: loader,
    maxAttempts: 2,
    logger: { log() {}, error: (m) => errLogs.push(m) },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes("status=pending")) {
        return new Response(JSON.stringify({
          ok: true,
          dispatches: [{ id: "mcd_fail", threadId: "thr_1", projectName: "P", threadTitle: "T", permalink: "/", authorKind: "user", agentUuid: AGENT_UUID, agentName: "OMPi-1", issueId: ISSUE_ID, issueKey: "OPS-1", parentCommentId: PARENT_ID, requestText: "hi" }],
        }), { status: 200 });
      }
      if (u.includes("status=sent")) return new Response(JSON.stringify({ ok: true, dispatches: [] }), { status: 200 });
      if (u.endsWith("/multica/dispatches/fail")) {
        failedPosts.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response(`denied token=${secretTok}`, { status: 500 });
    },
  });

  for (let i = 0; i < 5; i++) await bridge.pollOnce();
  assert.equal(errLogs.length, 2, "must cap attempts at maxAttempts=2");
  assert.equal(failedPosts.length, 1);
  assert.ok(errLogs.every((l) => !l.includes(secretTok)));
  assert.ok(!failedPosts[0].error.includes(secretTok));
});
