import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_REPLY_WAIT_TIMEOUT_MS,
  createBrokerTokenLoader,
  createMulticaBridge,
} from "./multica-bridge.mjs";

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
        { id: OUT_COMMENT_ID, parent_id: PARENT_ID, author_type: "member", author_id: "m1", content: "hi <!-- getbb-dispatch:mcd_1 -->", created_at: sentAtIso },
        { id: REPLY_COMMENT_ID, parent_id: OUT_COMMENT_ID, author_type: "agent", author_id: AGENT_UUID, content: "Backup verified OK.", created_at: replyAtIso },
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

test("multica-bridge routes concurrent dialogs strictly by parent_id, ignores foreign submissions, and hints unlinked replies without closing wait", async () => {
  const OTHER_COMMENT = "77777777-7777-4777-8777-777777777777";
  const OUT_1 = "aaaaaaaa-0001-4aaa-8aaa-aaaaaaaaaaaa";
  const OUT_2 = "aaaaaaaa-0002-4aaa-8aaa-aaaaaaaaaaaa";
  const FOREIGN = "bbbbbbbb-0024-4bbb-8bbb-bbbbbbbbbbbb";
  const UNLINKED = "cccccccc-0099-4ccc-8ccc-cccccccccccc";
  const REP_2 = "dddddddd-0002-4ddd-8ddd-dddddddddddd";
  const REP_1 = "dddddddd-0001-4ddd-8ddd-dddddddddddd";
  const now = Date.now();
  const ts = (offsetSec) => new Date(now + offsetSec * 1000).toISOString();

  const dispatches = [
    { id: "mcd_1", threadId: "thr_1", agentUuid: AGENT_UUID, agentName: "OMPi-1", issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID, multicaCommentId: OUT_1, sentAt: ts(-60), status: "sent", unlinkedCommentId: null },
    { id: "mcd_2", threadId: "thr_2", agentUuid: AGENT_UUID, agentName: "OMPi-1", issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID, multicaCommentId: OUT_2, sentAt: ts(-55), status: "sent", unlinkedCommentId: null },
  ];
  let threadComments = [
    { id: OUT_1, parent_id: PARENT_ID, author_type: "member", author_id: "m1", content: "q1 <!-- getbb-dispatch:mcd_1 -->", created_at: ts(-60) },
    { id: OUT_2, parent_id: PARENT_ID, author_type: "member", author_id: "m1", content: "q2 <!-- getbb-dispatch:mcd_2 -->", created_at: ts(-55) },
    { id: FOREIGN, parent_id: OTHER_COMMENT, author_type: "agent", author_id: AGENT_UUID, content: "Unrelated submission #24", created_at: ts(-45) },
  ];

  const deliveredReplies = [];
  const deliveredUnlinked = [];
  const bridge = createMulticaBridge({
    bbUrl: "http://127.0.0.1:38886",
    bbToken: "bb_tok_123456",
    multicaApiUrl: "http://127.0.0.1:18531",
    multicaWebUrl: "https://bb.example.com",
    multicaWorkspaceSlug: "demo",
    multicaWorkspaceId: WS_ID,
    tokenLoader: createBrokerTokenLoader({ source: "broker:test", readBroker: async () => "pat_test_123" }),
    logger: { log() {}, error() {} },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes("status=pending")) return new Response(JSON.stringify({ ok: true, dispatches: [] }), { status: 200 });
      if (u.includes("status=sent")) {
        return new Response(JSON.stringify({ ok: true, dispatches: dispatches.filter((d) => d.status === "sent") }), { status: 200 });
      }
      if (u.includes(`/api/issues/${ISSUE_ID}/comments?thread=${PARENT_ID}`)) {
        return new Response(JSON.stringify(threadComments), { status: 200 });
      }
      if (u.endsWith("/multica/dispatches/unlinked")) {
        const body = JSON.parse(String(init.body));
        const d = dispatches.find((x) => x.id === body.dispatchId);
        d.unlinkedCommentId = body.unlinkedCommentId;
        deliveredUnlinked.push(body);
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }
      if (u.endsWith("/multica/dispatches/reply")) {
        const body = JSON.parse(String(init.body));
        const d = dispatches.find((x) => x.id === body.dispatchId);
        assert.equal(body.replyParentId, d.multicaCommentId);
        d.status = "replied";
        deliveredReplies.push(body);
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${u}`);
    },
  });

  // Poll 1: foreign submission #24 ignored completely -> 0 replies, 0 unlinked hints, both stay 'sent'
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 0 });
  assert.equal(deliveredReplies.length, 0);
  assert.equal(deliveredUnlinked.length, 0);

  // Poll 2: unlinked thread-root reply -> thread link hint sent once per dispatch, waiting stays open
  threadComments = [...threadComments, { id: UNLINKED, parent_id: PARENT_ID, author_type: "agent", author_id: AGENT_UUID, content: "Unlinked note", created_at: ts(-35) }];
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 0 });
  assert.equal(deliveredReplies.length, 0);
  assert.equal(deliveredUnlinked.length, 2);
  assert.ok(deliveredUnlinked.every((x) => x.threadUrl.endsWith(`#comment-${PARENT_ID}`)));
  await bridge.pollOnce();
  assert.equal(deliveredUnlinked.length, 2);

  // Poll 3: dialog 2 direct reply arrives BEFORE dialog 1 -> only dialog 2 closes with its own reply
  threadComments = [...threadComments, { id: REP_2, parent_id: OUT_2, author_type: "agent", author_id: AGENT_UUID, content: "Dialog 2 answer", created_at: ts(-20) }];
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 1 });
  assert.equal(deliveredReplies.length, 1);
  assert.equal(deliveredReplies[0].dispatchId, "mcd_2");
  assert.equal(deliveredReplies[0].text, "Dialog 2 answer");
  assert.equal(dispatches[0].status, "sent");

  // Poll 4: late direct reply for dialog 1 arrives -> dialog 1 receives its own reply cleanly
  threadComments = [...threadComments, { id: REP_1, parent_id: OUT_1, author_type: "agent", author_id: AGENT_UUID, content: "Dialog 1 late answer", created_at: ts(-5) }];
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 1 });
  assert.equal(deliveredReplies.length, 2);
  assert.equal(deliveredReplies[1].dispatchId, "mcd_1");
  assert.equal(deliveredReplies[1].text, "Dialog 1 late answer");
  assert.equal(dispatches[0].status, "replied");
});

test("multica-bridge waits 3 hours by default: delivers reply after 40 minutes and posts one thread-link timeout notice after 3 hours", async () => {
  assert.equal(DEFAULT_REPLY_WAIT_TIMEOUT_MS, 3 * 60 * 60_000);
  const OUT_LONG = "aaaaaaaa-0040-4aaa-8aaa-aaaaaaaaaaaa";
  const REP_LONG = "dddddddd-0040-4ddd-8ddd-dddddddddddd";
  const OUT_STUCK = "aaaaaaaa-0180-4aaa-8aaa-aaaaaaaaaaaa";
  const t0 = Date.parse("2026-12-31T12:00:00Z");
  let fakeNow = t0;

  const dispatches = [
    {
      id: "mcd_40m", threadId: "thr_40m", agentUuid: AGENT_UUID, agentName: "OMPi-1",
      issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID,
      multicaCommentId: OUT_LONG, sentAt: new Date(t0).toISOString(), status: "sent",
    },
    {
      id: "mcd_3h", threadId: "thr_3h", agentUuid: AGENT_UUID, agentName: "OMPi-1",
      issueId: ISSUE_ID, issueKey: "OPS-10", parentCommentId: PARENT_ID,
      multicaCommentId: OUT_STUCK, sentAt: new Date(t0).toISOString(), status: "sent",
    },
  ];
  let threadComments = [
    { id: OUT_LONG, parent_id: PARENT_ID, author_type: "member", author_id: "m1", content: "long render <!-- getbb-dispatch:mcd_40m -->", created_at: new Date(t0).toISOString() },
    { id: OUT_STUCK, parent_id: PARENT_ID, author_type: "member", author_id: "m1", content: "stuck job <!-- getbb-dispatch:mcd_3h -->", created_at: new Date(t0).toISOString() },
  ];

  const deliveredReplies = [];
  const deliveredTimeouts = [];
  const bridge = createMulticaBridge({
    bbUrl: "http://127.0.0.1:38886",
    bbToken: "bb_tok_123456",
    multicaApiUrl: "http://127.0.0.1:18531",
    multicaWebUrl: "https://bb.example.com",
    multicaWorkspaceSlug: "demo",
    multicaWorkspaceId: WS_ID,
    nowMs: () => fakeNow,
    tokenLoader: createBrokerTokenLoader({ source: "broker:test", readBroker: async () => "pat_test_123" }),
    logger: { log() {}, error() {} },
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      if (u.includes("status=pending")) return new Response(JSON.stringify({ ok: true, dispatches: [] }), { status: 200 });
      if (u.includes("status=sent")) {
        return new Response(JSON.stringify({ ok: true, dispatches: dispatches.filter((d) => d.status === "sent") }), { status: 200 });
      }
      if (u.includes(`/api/issues/${ISSUE_ID}/comments?thread=${PARENT_ID}`)) {
        return new Response(JSON.stringify(threadComments), { status: 200 });
      }
      if (u.endsWith("/multica/dispatches/reply")) {
        const body = JSON.parse(String(init.body));
        const d = dispatches.find((x) => x.id === body.dispatchId);
        d.status = "replied";
        deliveredReplies.push(body);
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }
      if (u.endsWith("/multica/dispatches/timeout")) {
        const body = JSON.parse(String(init.body));
        const d = dispatches.find((x) => x.id === body.dispatchId);
        d.status = "timed_out";
        deliveredTimeouts.push(body);
        return new Response(JSON.stringify({ ok: true, duplicate: false }), { status: 200 });
      }
      throw new Error(`Unexpected URL ${u}`);
    },
  });

  // At +40 minutes (previously dropped at >30m): reply for mcd_40m arrives and is delivered; mcd_3h stays waiting with 0 timeout
  fakeNow = t0 + 40 * 60_000;
  threadComments = [
    ...threadComments,
    { id: REP_LONG, parent_id: OUT_LONG, author_type: "agent", author_id: AGENT_UUID, content: "Long video done at 40m.", created_at: new Date(fakeNow).toISOString() },
  ];
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 1 });
  assert.equal(deliveredReplies.length, 1);
  assert.equal(deliveredReplies[0].dispatchId, "mcd_40m");
  assert.equal(deliveredReplies[0].text, "Long video done at 40m.");
  assert.equal(deliveredTimeouts.length, 0);
  assert.equal(dispatches[1].status, "sent");

  // At +2h55m: still inside the 3h window -> still waiting, no timeout yet
  fakeNow = t0 + 175 * 60_000;
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 0 });
  assert.equal(deliveredTimeouts.length, 0);

  // At +3h01m: mcd_3h exceeds 3h with no reply -> posts one timeout notice with thread URL and transitions to timed_out
  fakeNow = t0 + 181 * 60_000;
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 0, timedOutCount: 1 });
  assert.equal(deliveredTimeouts.length, 1);
  assert.equal(deliveredTimeouts[0].dispatchId, "mcd_3h");
  assert.equal(deliveredTimeouts[0].waitHours, 3);
  assert.ok(deliveredTimeouts[0].threadUrl.endsWith(`#comment-${PARENT_ID}`));
  assert.equal(dispatches[1].status, "timed_out");

  // Subsequent poll does NOT duplicate timeout notice
  fakeNow = t0 + 190 * 60_000;
  assert.deepEqual(await bridge.pollOnce(), { sentCount: 0, repliedCount: 0 });
  assert.equal(deliveredTimeouts.length, 1);
});
