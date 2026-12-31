import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createMulticaApiClient, createMulticaTokenResolver, findAgentReplyAfter, readPrivateTokenFile } from "./multica-client.ts";
import { DEFAULT_REPLY_WATCH_TTL_MS, registerMulticaProvider } from "./multica-provider.ts";
import { MULTICA_MIGRATIONS } from "./multica-store.ts";
import {
  extractMulticaMentions,
  formatGetbbTimeoutNotice,
  isMulticaBridgeMessage,
  parseMulticaAgentsJson,
  parseMulticaTargetsJson,
  parseMulticaTokenSource,
} from "./multica-types.ts";
import plugin from "./server.ts";

const AGENT_OMPI = {
  id: "ompi-1",
  agentId: "11111111-1111-4111-8111-111111111111",
  name: "OMPi-1",
  description: "Multica worker agent",
  aliases: ["OMPi-1", "OMPi"],
};
const AGENT_AGY = {
  id: "agy-3",
  agentId: "22222222-2222-4222-8222-222222222222",
  name: "agy-3",
  description: "Multica ops agent",
  aliases: ["agy-3"],
};
const TARGET_A = {
  id: "ops-main",
  label: "Ops Room Thread",
  issueId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  issueKey: "OPS-10",
  parentCommentId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  description: "Main ops discussion thread",
};
const TARGET_B = {
  id: "release-thread",
  label: "Release Thread",
  issueId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  issueKey: "OPS-20",
  parentCommentId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  description: "Release coordination thread",
};

function makeThread(id = "thr_mc1") {
  return {
    id, projectId: "proj_1", environmentId: null, title: "Demo Dialog", titleFallback: null,
    status: "idle" as const, provider: "codex", model: "gpt-5", visibility: "visible" as const,
    createdAt: 1798600000000, updatedAt: 1798600000000, deletedAt: null, archivedAt: null,
  };
}

function makeDispatchCtx(thread: ReturnType<typeof makeThread>, text: string, blocks?: unknown[]) {
  return {
    thread,
    project: { id: "proj_1", name: "Demo Project" },
    initiator: "user" as const,
    senderThreadId: null,
    input: { text, blocks: blocks ?? [{ type: "text", text, mentions: [] }] },
    queuedMessages: [],
  } as never;
}

async function fetchJson(host: ReturnType<typeof createFakePluginHost>, method: string, path: string, body?: unknown) {
  const res = await host.harness.behavior.fetchHttp(method, path, {
    ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

test("multica validation: rejects root comments without parentCommentId UUID and rejects raw plaintext tokens", () => {
  assert.equal(parseMulticaTargetsJson(JSON.stringify([{ id: "t1", label: "Bad", issueId: TARGET_A.issueId, issueKey: "OPS-1", parentCommentId: "" }])).ok, false);
  assert.equal(parseMulticaTargetsJson(JSON.stringify([TARGET_A])).ok, true);
  assert.equal(parseMulticaAgentsJson(JSON.stringify([{ id: "a1", agentId: "not-uuid", name: "X" }])).ok, false);
  assert.equal(parseMulticaAgentsJson(JSON.stringify([AGENT_OMPI])).ok, true);

  // Raw plaintext tokens must be rejected; only broker:, file:, env: allowed
  assert.equal(parseMulticaTokenSource("pat_secret_123456").ok, false);
  assert.equal(parseMulticaTokenSource("broker:demo-ws-pat").ok, true);
  assert.equal(parseMulticaTokenSource("file:/run/secrets/multica.token").ok, true);
  assert.equal(parseMulticaTokenSource("env:MULTICA_PAT").ok, true);

  // Token file permissions guard (0644 rejected, 0600 accepted)
  const dir = mkdtempSync(join(tmpdir(), "bb-mc-tok-"));
  try {
    const f = join(dir, "tok");
    writeFileSync(f, "tok_value_abc123\n", { mode: 0o644 });
    chmodSync(f, 0o644);
    assert.throws(() => readPrivateTokenFile(f), /0600/);
    chmodSync(f, 0o600);
    assert.equal(readPrivateTokenFile(f), "tok_value_abc123");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("multica provider is disabled by default: zero mention items, zero dispatches, 403 on bind", async () => {
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: "[]",
      multicaEnabled: false,
      multicaAgents: JSON.stringify([AGENT_OMPI]),
      multicaTargets: JSON.stringify([TARGET_A]),
    },
    sdk: {
      projects: { list: async () => [] },
      threads: { get: async () => makeThread(), timeline: async () => ({ maxSeq: 0, rows: [] }), queuedMessages: { list: async () => [] }, send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }) },
    } as never,
  });
  try {
    await plugin(host.bb);
    const ctx = { query: "ompi", trigger: "@" as const, projectId: "proj_1", threadId: "thr_mc1", experimental_signal: new AbortController().signal };
    const agentProv = host.harness.inspection.registrations.mentionProviders.find((p) => p.id === "multica-agent")!;
    const targetProv = host.harness.inspection.registrations.mentionProviders.find((p) => p.id === "multica-target")!;
    assert.deepEqual(await agentProv.search(ctx), []);
    assert.deepEqual(await targetProv.search({ ...ctx, query: "ops" }), []);

    const bindRes = await fetchJson(host, "POST", "/multica/bind", { threadId: "thr_mc1", targetId: "ops-main" });
    assert.equal(bindRes.status, 403);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("multica allowlist, access errors, remembered binding, 1-call=1-comment dedupe, and anti-loop", async () => {
  const sentToGetbb: string[] = [];
  let seq = 10;
  const thr = makeThread("thr_allow1");
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: "[]",
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI, AGENT_AGY]),
      multicaTargets: JSON.stringify([TARGET_A, TARGET_B]),
    },
    sdk: {
      projects: { list: async () => [{ id: "proj_1", name: "Demo Project" }] },
      threads: {
        get: async () => thr,
        timeline: async () => ({ maxSeq: seq, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async (args: { input: Array<{ text?: string }> }) => {
          sentToGetbb.push(args.input[0]?.text ?? "");
          seq += 1;
          return { ok: true, delivery: "sent", messageSequence: seq };
        },
      },
    } as never,
  });

  try {
    await plugin(host.bb);
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;

    // 1. Forbidden target via HTTP API -> 403
    const badBind = await fetchJson(host, "POST", "/multica/bind", { threadId: thr.id, targetId: "secret-admin-flat" });
    assert.equal(badBind.status, 403);
    assert.equal(badBind.data.code, "target_forbidden");

    // 2. Forbidden flat reference in user prompt (#SECRET-99) -> denied, 0 dispatches created
    await hook(makeDispatchCtx(thr, "@OMPi-1 #SECRET-99 check private data"));
    await new Promise((r) => setTimeout(r, 20));
    const afterForbidden = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as unknown[];
    assert.equal(afterForbidden.length, 0);
    assert.ok(sentToGetbb.some((t) => t.includes("Access denied") && t.includes("[no-ping]")));

    // 3. Unbound thread with 2 allowed targets -> prompts once, stores awaiting_target; target reply promotes it
    await hook(makeDispatchCtx(thr, "@OMPi-1 inspect deployment health"));
    await new Promise((r) => setTimeout(r, 20));
    const waiting = (await fetchJson(host, "GET", "/multica/dispatches?status=awaiting_target")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(waiting.length, 1);
    assert.ok(sentToGetbb.some((t) => t.includes("#ops-main") && t.includes("#release-thread")));

    // Reply with #ops-main -> binds thread & promotes waiting dispatch to pending
    await hook(makeDispatchCtx(thr, "#ops-main"));
    const pending1 = (await fetchJson(host, "GET", "/multica/dispatches?status=pending")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(pending1.length, 1);
    assert.equal(pending1[0].targetId, "ops-main");
    const dispatchId = String(pending1[0].id);

    // 4. Duplicate dispatch replay -> STILL 1 dispatch (1 call = 1 comment)
    await hook(makeDispatchCtx(thr, "@OMPi-1 inspect deployment health"));
    const pendingAfterDup = (await fetchJson(host, "GET", "/multica/dispatches?status=pending")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(pendingAfterDup.length, 1);

    // 5. Bridge marks sent twice -> second call is duplicate, only 1 GetBB sent notice
    const commentId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const commentUrl = `https://bb.example.com/demo/issues/OPS-10#comment-${commentId}`;
    const sentCountBefore = sentToGetbb.length;
    const s1 = await fetchJson(host, "POST", "/multica/dispatches/sent", { dispatchId, multicaCommentId: commentId, multicaCommentUrl: commentUrl });
    const s2 = await fetchJson(host, "POST", "/multica/dispatches/sent", { dispatchId, multicaCommentId: commentId, multicaCommentUrl: commentUrl });
    assert.equal(s1.status, 200);
    assert.equal(s1.data.duplicate, false);
    assert.equal(s2.data.duplicate, true);
    assert.equal(sentToGetbb.length, sentCountBefore + 1);
    assert.ok(sentToGetbb.at(-1)!.includes(commentUrl));

    // 6. Anti-loop: confirmation notice and returned reply never trigger new dispatches
    await hook(makeDispatchCtx(thr, sentToGetbb.at(-1)!));
    const replyCommentId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const replyUrl = `https://bb.example.com/demo/issues/OPS-10#comment-${replyCommentId}`;
    const r1 = await fetchJson(host, "POST", "/multica/dispatches/reply", { dispatchId, replyCommentId, replyCommentUrl: replyUrl, text: "Checked @OMPi-1 status: all green." });
    const r2 = await fetchJson(host, "POST", "/multica/dispatches/reply", { dispatchId, replyCommentId, replyCommentUrl: replyUrl, text: "Checked @OMPi-1 status: all green." });
    assert.equal(r1.data.duplicate, false);
    assert.equal(r2.data.duplicate, true);
    await hook(makeDispatchCtx(thr, sentToGetbb.at(-1)!));

    // 7. Second distinct call in SAME GetBB thread -> remembers ops-main automatically without asking!
    await hook(makeDispatchCtx(thr, "@agy-3 run follow-up verification"));
    const allDispatches = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(allDispatches.length, 2, "only the 2 real mentions should exist (0 duplicates, 0 echo loops)");
    assert.equal(allDispatches[1].status, "pending");
    assert.equal(allDispatches[1].targetId, "ops-main");
    assert.equal(allDispatches[1].agentSpecId, "agy-3");

    // 8. Anti-loop parser check on quoted/code/header texts
    const suppressed = extractMulticaMentions({ text: "[From: OMPi-1] Handled @OMPi-1" }, [AGENT_OMPI], [TARGET_A]);
    assert.equal(suppressed.suppressed, true);
    assert.equal(suppressed.agents.length, 0);

    // 9. Revoked allowlist: remove ops-main from multicaTargets -> previously bound thread is now denied (0 new dispatches)
    await host.harness.behavior.setSettings({
      publicUrl: "https://bb.example.com",
      assistants: "[]",
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI, AGENT_AGY]),
      multicaTargets: JSON.stringify([TARGET_B]),
    });
    const beforeRevoked = sentToGetbb.length;
    await hook(makeDispatchCtx(thr, "@OMPi-1 try after access revoked"));
    await new Promise((r) => setTimeout(r, 20));
    const afterRevoked = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(afterRevoked.length, 2, "revoked target must NOT create a third dispatch");
    assert.ok(sentToGetbb.slice(beforeRevoked).some((t) => t.includes("Access denied")));
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("multica client enforces parentCommentId UUID, reads broker token without leaking, and detects target agent reply only", async () => {
  const tokenSecret = "pat_super_secret_broker_999";
  let brokerCalls = 0;
  const resolver = createMulticaTokenResolver({
    getSource: () => "broker:demo-ws-pat",
    readBroker: async () => {
      brokerCalls += 1;
      return tokenSecret;
    },
  });

  const posted: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const client = createMulticaApiClient({
    getApiUrl: () => "http://127.0.0.1:18531",
    getWorkspaceId: () => "99999999-9999-4999-8999-999999999999",
    resolveToken: (o) => resolver.resolve(o),
    fetchImpl: (async (url: string | URL, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        posted.push({ url: String(url), body, auth: headers.Authorization });
        return new Response(JSON.stringify({ id: "12345678-1234-4123-8123-1234567890ab", issue_id: TARGET_A.issueId, parent_id: body.parent_id, created_at: "2026-12-31T13:00:00Z" }), { status: 201 });
      }
      return new Response(`forbidden ${tokenSecret}`, { status: 403 });
    }) as typeof fetch,
  });

  // Root comment (empty parentCommentId) MUST throw before network call
  await assert.rejects(
    () => client.postReplyComment({ issueId: TARGET_A.issueId, parentCommentId: "", content: "hi" }),
    /parentCommentId/,
  );
  assert.equal(posted.length, 0);

  // Valid reply passes parent_id and caches broker token
  const saved = await client.postReplyComment({ issueId: TARGET_A.issueId, parentCommentId: TARGET_A.parentCommentId, content: "hello" });
  assert.equal(saved.parentId, TARGET_A.parentCommentId);
  assert.equal(brokerCalls, 1);
  assert.equal(posted[0].auth, `Bearer ${tokenSecret}`);

  // Error messages MUST redact resolved broker token
  await assert.rejects(
    () => client.listThreadComments({ issueId: TARGET_A.issueId, parentCommentId: TARGET_A.parentCommentId }),
    (err: Error) => !err.message.includes(tokenSecret) && err.message.includes("[REDACTED_MULTICA_TOKEN]"),
  );

  // findAgentReplyAfter matches ONLY direct reply with parent_id === afterCommentId, ignoring foreign comments
  const reqId = "12345678-1234-4123-8123-1234567890ab";
  const rootId = "99999999-9999-4999-8999-999999999999";
  const otherCommentId = "88888888-8888-4888-8888-888888888888";
  const found = findAgentReplyAfter({
    afterCommentId: reqId,
    threadRootId: rootId,
    afterCreatedAt: "2026-12-31T13:00:00Z",
    expectedAgentUuid: AGENT_OMPI.agentId,
    comments: [
      { id: reqId, parent_id: rootId, author_type: "member", author_id: "u1", content: "hi <!-- getbb-dispatch:mcd_1 -->", created_at: "2026-12-31T13:00:00Z" },
      { id: "22345678-1234-4123-8123-1234567890ab", parent_id: reqId, author_type: "agent", author_id: AGENT_AGY.agentId, content: "wrong agent", created_at: "2026-12-31T13:00:05Z" },
      { id: "42345678-1234-4123-8123-1234567890ab", parent_id: otherCommentId, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "Unrelated submission #24", created_at: "2026-12-31T13:00:07Z" },
      { id: "32345678-1234-4123-8123-1234567890ab", parent_id: reqId, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "All checks passed.", created_at: "2026-12-31T13:00:10Z" },
    ],
  });
  assert.deepEqual(found, {
    kind: "reply",
    id: "32345678-1234-4123-8123-1234567890ab",
    parentId: reqId,
    content: "All checks passed.",
    createdAt: "2026-12-31T13:00:10Z",
  });
});

test("parent-bound reply matching: two requests + foreign submission in same thread deliver only own replies, unlinked reply gives thread link without closing wait", async () => {
  const ROOT = TARGET_A.parentCommentId;
  const OTHER = "77777777-7777-4777-8777-777777777777";
  const REQ_1 = "11111111-1111-4111-8111-000000000001";
  const REQ_2 = "11111111-1111-4111-8111-000000000002";
  const FOREIGN = "22222222-2222-4222-8222-000000000024";
  const UNLINKED = "33333333-3333-4333-8333-000000000099";
  const REPLY_2 = "44444444-4444-4444-8444-000000000002";
  const REPLY_1 = "44444444-4444-4444-8444-000000000001";

  // Phase 1: only a foreign submission (replying to OTHER) arrives after REQ_1 & REQ_2 -> BOTH keep waiting (null)
  const phase1 = [
    { id: REQ_1, parent_id: ROOT, author_type: "member", author_id: "u1", content: "q1 <!-- getbb-dispatch:mcd_1 -->", created_at: "2026-12-31T13:53:01Z" },
    { id: REQ_2, parent_id: ROOT, author_type: "member", author_id: "u1", content: "q2 <!-- getbb-dispatch:mcd_2 -->", created_at: "2026-12-31T13:53:05Z" },
    { id: FOREIGN, parent_id: OTHER, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "Unrelated video report #24", created_at: "2026-12-31T13:53:12Z" },
  ];
  assert.equal(findAgentReplyAfter({ comments: phase1, afterCommentId: REQ_1, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:01Z", expectedAgentUuid: AGENT_OMPI.agentId }), null);
  assert.equal(findAgentReplyAfter({ comments: phase1, afterCommentId: REQ_2, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:05Z", expectedAgentUuid: AGENT_OMPI.agentId }), null);

  // Phase 2: agent replies to thread root without linking to REQ_1 -> returns kind="unlinked" (never guesses content)
  const phase2 = [
    ...phase1,
    { id: UNLINKED, parent_id: ROOT, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "General thread update", created_at: "2026-12-31T13:53:20Z" },
  ];
  assert.deepEqual(
    findAgentReplyAfter({ comments: phase2, afterCommentId: REQ_1, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:01Z", expectedAgentUuid: AGENT_OMPI.agentId }),
    { kind: "unlinked", id: UNLINKED, createdAt: "2026-12-31T13:53:20Z" },
  );

  // Phase 3: direct reply for REQ_2 arrives BEFORE REQ_1 -> REQ_2 gets REPLY_2, REQ_1 still does NOT get REPLY_2
  const phase3 = [
    ...phase2,
    { id: REPLY_2, parent_id: REQ_2, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "Answer for dialog 2", created_at: "2026-12-31T13:53:30Z" },
  ];
  assert.equal(findAgentReplyAfter({ comments: phase3, afterCommentId: REQ_2, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:05Z", expectedAgentUuid: AGENT_OMPI.agentId })?.kind, "reply");
  assert.equal(findAgentReplyAfter({ comments: phase3, afterCommentId: REQ_1, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:01Z", expectedAgentUuid: AGENT_OMPI.agentId })?.kind, "unlinked");

  // Phase 4: late direct reply for REQ_1 arrives -> REQ_1 now gets REPLY_1 (direct match beats unlinked!)
  const phase4 = [
    ...phase3,
    { id: REPLY_1, parent_id: REQ_1, author_type: "agent", author_id: AGENT_OMPI.agentId, content: "Answer for dialog 1", created_at: "2026-12-31T13:54:05Z" },
  ];
  assert.deepEqual(
    findAgentReplyAfter({ comments: phase4, afterCommentId: REQ_1, threadRootId: ROOT, afterCreatedAt: "2026-12-31T13:53:01Z", expectedAgentUuid: AGENT_OMPI.agentId }),
    { kind: "reply", id: REPLY_1, parentId: REQ_1, content: "Answer for dialog 1", createdAt: "2026-12-31T13:54:05Z" },
  );

  // Server HTTP contract: /unlinked posts thread link once while keeping status='sent'; /reply rejects mismatched replyParentId with 409
  const sentNotices: string[] = [];
  let seq = 1;
  const thr = makeThread("thr_parent1");
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: "[]",
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI]),
      multicaTargets: JSON.stringify([{ ...TARGET_A, defaultAgentId: "ompi-1", aliases: ["ops-a"] }]),
    },
    sdk: {
      projects: { list: async () => [{ id: "proj_1", name: "Demo" }] },
      threads: {
        get: async () => thr,
        timeline: async () => ({ maxSeq: seq, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async (args: { input: Array<{ text?: string }> }) => {
          sentNotices.push(args.input[0]?.text ?? "");
          seq += 1;
          return { ok: true, delivery: "sent", messageSequence: seq };
        },
      },
    } as never,
  });

  try {
    await plugin(host.bb);
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(makeDispatchCtx(thr, "@ops-a verify parent guard"));
    const dId = ((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>)[0].id as string;
    await fetchJson(host, "POST", "/multica/dispatches/sent", {
      dispatchId: dId,
      multicaCommentId: REQ_1,
      multicaCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${REQ_1}`,
    });

    // Unlinked hint posts thread URL once and keeps status='sent'
    const u1 = await fetchJson(host, "POST", "/multica/dispatches/unlinked", {
      dispatchId: dId,
      unlinkedCommentId: UNLINKED,
      threadUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${ROOT}`,
    });
    assert.equal(u1.status, 200);
    assert.equal(u1.data.duplicate, false);
    assert.equal((u1.data.dispatch as Record<string, unknown>).status, "sent");
    assert.ok(sentNotices.at(-1)!.includes(`#comment-${ROOT}`) && sentNotices.at(-1)!.includes("without linking"));

    // Duplicate unlinked call is idempotent
    const u2 = await fetchJson(host, "POST", "/multica/dispatches/unlinked", {
      dispatchId: dId,
      unlinkedCommentId: UNLINKED,
      threadUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${ROOT}`,
    });
    assert.equal(u2.data.duplicate, true);

    // Mismatched replyParentId rejected with 409, status stays 'sent'
    const bad = await fetchJson(host, "POST", "/multica/dispatches/reply", {
      dispatchId: dId,
      replyCommentId: FOREIGN,
      replyCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${FOREIGN}`,
      replyParentId: OTHER,
      text: "Foreign report",
    });
    assert.equal(bad.status, 409);
    assert.equal(bad.data.error, "reply_parent_mismatch");

    // Late valid reply with replyParentId === REQ_1 succeeds and transitions to 'replied'
    const good = await fetchJson(host, "POST", "/multica/dispatches/reply", {
      dispatchId: dId,
      replyCommentId: REPLY_1,
      replyCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${REPLY_1}`,
      replyParentId: REQ_1,
      text: "Real answer for dialog 1",
    });
    assert.equal(good.status, 200);
    assert.equal((good.data.dispatch as Record<string, unknown>).status, "replied");
    assert.ok(sentNotices.at(-1)!.includes("[From: OMPi-1] Real answer for dialog 1"));
    assert.ok(sentNotices.at(-1)!.includes("[no-ping]"));
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("Multica reply delivered into GetBB never creates false external-assistant claims even when text mentions another assistant", async () => {
  const sentNotices: string[] = [];
  let seq = 1;
  const thr = makeThread("thr_noping1");
  const REQ_1 = "11111111-1111-4111-8111-000000000011";
  const REPLY_1 = "44444444-4444-4444-8444-000000000011";

  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: JSON.stringify([
        { id: "reviewer", name: "Reviewer Helper", description: "External reviewer", aliases: ["Reviewer Helper", "Reviewer"] },
      ]),
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI]),
      multicaTargets: JSON.stringify([{ ...TARGET_A, defaultAgentId: "ompi-1", aliases: ["ops-a"] }]),
    },
    sdk: {
      projects: { list: async () => [{ id: "proj_1", name: "Demo" }] },
      threads: {
        get: async () => thr,
        timeline: async () => ({ maxSeq: seq, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async (args: { input: Array<{ text?: string }> }) => {
          sentNotices.push(args.input[0]?.text ?? "");
          seq += 1;
          return { ok: true, delivery: "sent", messageSequence: seq };
        },
      },
    } as never,
  });

  try {
    await plugin(host.bb);
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(makeDispatchCtx(thr, "@ops-a run check"));
    const dId = ((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>)[0].id as string;
    await fetchJson(host, "POST", "/multica/dispatches/sent", {
      dispatchId: dId,
      multicaCommentId: REQ_1,
      multicaCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${REQ_1}`,
    });

    // Deliver a Multica reply whose body contains an external-assistant mention ([@Reviewer Helper](...) and @Reviewer)
    const delivered = await fetchJson(host, "POST", "/multica/dispatches/reply", {
      dispatchId: dId,
      replyCommentId: REPLY_1,
      replyCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${REPLY_1}`,
      replyParentId: REQ_1,
      text: "Done — cc [@Reviewer Helper](mention://member/11111111-1111-4111-8111-111111111111) and @Reviewer.",
    });
    assert.equal(delivered.status, 200);
    const postedReply = sentNotices.at(-1)!;
    assert.ok(postedReply.includes("(Multica: https://bb.example.com/demo/issues/OPS-10#comment-") && postedReply.includes("[no-ping]"));

    // Simulate GetBB dispatching that posted Multica reply (both with [no-ping] and legacy without [no-ping]) and model quoting it on thread.idle
    await hook({ ...makeDispatchCtx(thr, postedReply), originPluginId: "assistant-mentions" });
    await hook(makeDispatchCtx(thr, postedReply.replace(" [no-ping]", "")));
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thr,
      lastAssistantText: `Received: ${postedReply}`,
    });

    const claimsRes = await fetchJson(host, "GET", "/claims?limit=20");
    assert.equal((claimsRes.data.claims as unknown[]).length, 0, "Multica replies must never create external-assistant claims");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("named Multica routes show flat/thread/agent before sending, dispatch by route alias, and reject unknown routes clearly", async () => {
  const sentToGetbb: string[] = [];
  let seq = 1;
  const thr = makeThread("thr_route1");
  const ROUTE_VIDEO = { ...TARGET_A, id: "route-video", label: "Video Harness", defaultAgentId: "ompi-1", aliases: ["route-video"] };
  const ROUTE_ENV = { ...TARGET_B, id: "route-env", label: "Environment", defaultAgentId: "agy-3", aliases: ["route-env"] };

  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: "[]",
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI, AGENT_AGY]),
      multicaTargets: JSON.stringify([ROUTE_VIDEO, ROUTE_ENV]),
    },
    sdk: {
      projects: { list: async () => [{ id: "proj_1", name: "Demo Project" }] },
      threads: {
        get: async () => thr,
        timeline: async () => ({ maxSeq: seq, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async (args: { input: Array<{ text?: string }> }) => {
          sentToGetbb.push(args.input[0]?.text ?? "");
          seq += 1;
          return { ok: true, delivery: "sent", messageSequence: seq };
        },
      },
    } as never,
  });

  try {
    await plugin(host.bb);
    const targetProv = host.harness.inspection.registrations.mentionProviders.find((p) => p.id === "multica-target")!;
    const items = await targetProv.search({
      query: "route",
      trigger: "@",
      projectId: "proj_1",
      threadId: thr.id,
      experimental_signal: new AbortController().signal,
    });
    assert.equal(items.length, 2);
    assert.equal(items[0].title, "route-video");
    assert.equal(items[0].subtitle, "OPS-10 · Video Harness → OMPi-1");
    assert.equal(items[1].title, "route-env");
    assert.equal(items[1].subtitle, "OPS-20 · Environment → agy-3");

    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;

    // 1. Unknown route (@route-voice or #route-voice) -> clear refusal listing ONLY allowed routes, 0 dispatches
    await hook(makeDispatchCtx(thr, "@route-voice send audio status"));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as unknown[]).length, 0);
    assert.ok(sentToGetbb.at(-1)!.includes("route-voice") && sentToGetbb.at(-1)!.includes("`route-video`") && sentToGetbb.at(-1)!.includes("`route-env`"));

    // 2. Allowed named route (@route-video) -> dispatches directly to OPS-10 + parentCommentId + OMPi-1 without asking
    await hook(makeDispatchCtx(thr, "@route-video render check"));
    const dispatches = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(dispatches.length, 1);
    assert.equal(dispatches[0].status, "pending");
    assert.equal(dispatches[0].targetId, "route-video");
    assert.equal(dispatches[0].issueKey, "OPS-10");
    assert.equal(dispatches[0].agentSpecId, "ompi-1");

    // 3. Model replies on thread.idle repeating @route-video or @OMPi-1 MUST NEVER trigger Multica
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thr,
      lastAssistantText: "Got it, forwarded to @route-video and @OMPi-1 — waiting for reply.",
    });
    const afterEcho = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>;
    assert.equal(afterEcho.length, 1);

    // 4. Model reply on thread.idle repeating unknown @route-voice MUST NEVER emit a refusal notice
    const noticeCountBefore = sentToGetbb.length;
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thr,
      lastAssistantText: "Echo @route-voice and @route-voice again",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sentToGetbb.length, noticeCountBefore);

    // 5. Even on a fresh turn where user did NOT mention Multica, model reply on thread.idle NEVER triggers Multica
    await hook(makeDispatchCtx(thr, "Please ask the video harness for status."));
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { ...thr, updatedAt: new Date(Date.now() + 2_000).toISOString() },
      lastAssistantText: "@route-video please report render status",
    });
    assert.equal(((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as unknown[]).length, 1);

    // 6. Non-human dispatches (initiator=agent, senderThreadId set, originPluginId set) and quoted mentions (> @route-video) NEVER trigger Multica
    await hook({ ...makeDispatchCtx(thr, "@route-video from agent"), initiator: "agent" });
    await hook({ ...makeDispatchCtx(thr, "@route-video from child thread"), senderThreadId: "thr_child_1" });
    await hook({ ...makeDispatchCtx(thr, "@route-video from plugin"), originPluginId: "assistant-mentions" });
    await hook(makeDispatchCtx(thr, "> @route-video quoted text only"));
    assert.equal(((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as unknown[]).length, 1);

    // 7. Model handoff instructions: both resolve() and contributeInstructions() forbid premature "done"/"готово"
    const resolvedRoute = await targetProv.resolve("route-video");
    assert.ok(resolvedRoute.context.includes("готово") && resolvedRoute.context.includes("waiting for reply"));
    const instrProvider = host.harness.inspection.registrations.instructionProvider;
    assert.ok(instrProvider, "expected contributeInstructions provider registered");
    const instr = instrProvider({ threadId: thr.id, projectId: "proj_1" });
    assert.ok(instr && instr.includes("@route-video") && instr.includes("готово") && instr.includes("[From: <Agent>]"));
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("3h wait window: POST /multica/dispatches/timeout posts one thread-link line without false claims, and direct mode handles 40m reply + >3h timeout", async () => {
  assert.equal(DEFAULT_REPLY_WATCH_TTL_MS, 3 * 60 * 60_000);
  const ROOT = TARGET_A.parentCommentId;
  const REQ_1 = "11111111-1111-4111-8111-000000000075";
  const threadUrl = `https://bb.example.com/demo/issues/OPS-10#comment-${ROOT}`;

  // 1. Format check: single line, thread link, [no-ping], recognized as bridge message (0 false claims)
  const line = formatGetbbTimeoutNotice({ agentName: "OMPi-1", issueKey: "OPS-10", threadUrl, waitHours: 3 });
  assert.equal(line.includes("\n"), false);
  assert.ok(line.includes(threadUrl) && line.includes("3h") && line.includes("[no-ping]"));
  assert.equal(isMulticaBridgeMessage(line), true);

  // 2. Server HTTP contract: POST /multica/dispatches/timeout is idempotent and suppresses external-assistant claims
  const sentNotices: string[] = [];
  let seq = 1;
  const thr = makeThread("thr_timeout1");
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      assistants: JSON.stringify([
        { id: "ava", name: "Helper Assistant", description: "External assistant", aliases: ["Helper", "OMPi-1"] },
      ]),
      multicaEnabled: true,
      multicaMode: "bridge",
      multicaAgents: JSON.stringify([AGENT_OMPI]),
      multicaTargets: JSON.stringify([{ ...TARGET_A, defaultAgentId: "ompi-1", aliases: ["ops-a"] }]),
    },
    sdk: {
      projects: { list: async () => [{ id: "proj_1", name: "Demo" }] },
      threads: {
        get: async () => thr,
        timeline: async () => ({ maxSeq: seq, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async (args: { input: Array<{ text?: string }> }) => {
          sentNotices.push(args.input[0]?.text ?? "");
          seq += 1;
          return { ok: true, delivery: "sent", messageSequence: seq };
        },
      },
    } as never,
  });

  try {
    await plugin(host.bb);
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(makeDispatchCtx(thr, "@ops-a long render job"));
    const dId = ((await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as Array<Record<string, unknown>>)[0].id as string;
    await fetchJson(host, "POST", "/multica/dispatches/sent", {
      dispatchId: dId,
      multicaCommentId: REQ_1,
      multicaCommentUrl: `https://bb.example.com/demo/issues/OPS-10#comment-${REQ_1}`,
    });

    const t1 = await fetchJson(host, "POST", "/multica/dispatches/timeout", {
      dispatchId: dId,
      threadUrl,
      waitHours: 3,
    });
    assert.equal(t1.status, 200);
    assert.equal(t1.data.duplicate, false);
    const disp1 = t1.data.dispatch as Record<string, unknown>;
    assert.equal(disp1.status, "timed_out");
    assert.ok(disp1.timedOutAt);
    assert.equal(typeof disp1.timeoutNoticeSeq, "number");
    const timeoutText = sentNotices.at(-1)!;
    assert.equal(timeoutText.includes("\n"), false);
    assert.ok(timeoutText.includes(threadUrl) && timeoutText.includes("[no-ping]"));

    // Repeat call is strictly idempotent (zero duplicate notice)
    const countBefore = sentNotices.length;
    const t2 = await fetchJson(host, "POST", "/multica/dispatches/timeout", {
      dispatchId: dId,
      threadUrl,
      waitHours: 3,
    });
    assert.equal(t2.status, 200);
    assert.equal(t2.data.duplicate, true);
    assert.equal(sentNotices.length, countBefore);

    // Timeout notice echoed into message.dispatch creates zero external-assistant claims and zero new Multica dispatches
    await hook(makeDispatchCtx(thr, timeoutText));
    const claims = (await fetchJson(host, "GET", "/claims?includeReplied=true")).data.claims as unknown[];
    assert.equal(claims.length, 0);
    const allDisps = (await fetchJson(host, "GET", "/multica/dispatches")).data.dispatches as unknown[];
    assert.equal(allDisps.length, 1);

    const statusRes = await fetchJson(host, "GET", "/multica/status");
    assert.equal((statusRes.data.dispatches as Record<string, number>).timed_out, 1);
  } finally {
    await host.harness.lifecycle.dispose();
  }

  // 3. Direct mode with simulated clock: +40m reply succeeds; +3h01m unanswered dispatch times out with one thread-link line
  const directNotices: string[] = [];
  let directSeq = 1;
  const t0 = Date.parse("2026-12-31T12:00:00Z");
  let fakeNow = t0;
  let postCounter = 0;
  const REQ_40M = "11111111-1111-4111-8111-000000000040";
  const REQ_3H = "11111111-1111-4111-8111-000000000180";
  const REP_40M = "44444444-4444-4444-8444-000000000040";
  let directComments: Array<Record<string, unknown>> = [];

  const directHost = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    sdk: {
      threads: {
        send: async (args: { input: Array<{ text?: string }> }) => {
          directNotices.push(args.input[0]?.text ?? "");
          directSeq += 1;
          return { ok: true, delivery: "sent", messageSequence: directSeq };
        },
      },
    } as never,
  });

  try {
    const db = directHost.bb.storage.database();
    directHost.bb.storage.migrate(db, [...MULTICA_MIGRATIONS]);
    const dirTokenVar = "BB_TEST_MULTICA_DIRECT_3H_TOK";
    process.env[dirTokenVar] = "pat_direct_test_token_3h";
    const prov = registerMulticaProvider({
      bb: directHost.bb,
      db,
      nowMs: () => fakeNow,
      getConfig: () => ({
        enabled: true,
        mode: "direct",
        apiUrl: "http://127.0.0.1:18531",
        webUrl: "https://bb.example.com",
        workspaceSlug: "demo",
        workspaceId: "22222222-2222-4222-8222-222222222222",
        tokenSource: `env:${dirTokenVar}`,
        brokerBin: "",
        brokerTaskRef: "",
        agentLabel: "Multica Agents",
        targetLabel: "Multica Flats & Threads",
        agents: [AGENT_OMPI],
        targets: [{ ...TARGET_A, defaultAgentId: "ompi-1", aliases: ["ops-a"] }],
      }),
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (init.method === "POST" && u.endsWith(`/api/issues/${TARGET_A.issueId}/comments`)) {
          postCounter += 1;
          const id = postCounter === 1 ? REQ_40M : REQ_3H;
          directComments.push({ id, parent_id: ROOT, author_type: "member", author_id: "u1", content: String(init.body), created_at: new Date(fakeNow).toISOString() });
          return new Response(JSON.stringify({ id, issue_id: TARGET_A.issueId, parent_id: ROOT, created_at: new Date(fakeNow).toISOString() }), { status: 201 });
        }
        if (u.includes(`/api/issues/${TARGET_A.issueId}/comments?thread=${ROOT}`)) {
          return new Response(JSON.stringify(directComments), { status: 200 });
        }
        throw new Error(`Unexpected direct URL ${u}`);
      },
    });

    prov.captureFromMessage({
      text: "@ops-a 40m video render",
      sourceKind: "message.dispatch",
      dedupePrefix: "d_40m",
      authorKind: "user",
      projectId: "proj_1",
      projectName: "Demo",
      threadId: "thr_d40m",
      threadTitle: "40m",
      permalink: "https://bb.example.com/projects/proj_1/threads/thr_d40m",
    });
    prov.captureFromMessage({
      text: "@ops-a 3h stuck render",
      sourceKind: "message.dispatch",
      dedupePrefix: "d_3h",
      authorKind: "user",
      projectId: "proj_1",
      projectName: "Demo",
      threadId: "thr_d3h",
      threadTitle: "3h",
      permalink: "https://bb.example.com/projects/proj_1/threads/thr_d3h",
    });

    await prov.runDirectTick();
    // Anchor both sent_at timestamps deterministically to t0
    db.prepare("UPDATE multica_dispatches SET sent_at = ?").run(new Date(t0).toISOString());

    // At +40m: reply arrives for REQ_40M -> delivered cleanly; REQ_3H stays sent
    fakeNow = t0 + 40 * 60_000;
    directComments.push({
      id: REP_40M,
      parent_id: REQ_40M,
      author_type: "agent",
      author_id: AGENT_OMPI.agentId,
      content: "Rendered in 40 minutes.",
      created_at: new Date(fakeNow).toISOString(),
    });
    await prov.runDirectTick();
    const after40 = prov.store.listDispatches();
    assert.equal(after40.find((d) => d.threadId === "thr_d40m")?.status, "replied");
    assert.equal(after40.find((d) => d.threadId === "thr_d3h")?.status, "sent");
    assert.ok(directNotices.some((n) => n.includes("Rendered in 40 minutes.")));

    // At +3h01m: REQ_3H times out with single-line notice containing thread URL
    fakeNow = t0 + 181 * 60_000;
    await prov.runDirectTick();
    const after3h = prov.store.listDispatches();
    assert.equal(after3h.find((d) => d.threadId === "thr_d3h")?.status, "timed_out");
    const timeoutNotices = directNotices.filter((n) => n.includes("No reply from OMPi-1") && n.includes(threadUrl));
    assert.equal(timeoutNotices.length, 1);

    // Repeat tick never re-notifies
    fakeNow = t0 + 200 * 60_000;
    await prov.runDirectTick();
    assert.equal(directNotices.filter((n) => n.includes("No reply from OMPi-1")).length, 1);
    delete process.env[dirTokenVar];
  } finally {
    await directHost.harness.lifecycle.dispose();
  }
});
