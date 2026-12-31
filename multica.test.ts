import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createMulticaApiClient, createMulticaTokenResolver, findAgentReplyAfter, readPrivateTokenFile } from "./multica-client.ts";
import { extractMulticaMentions, parseMulticaAgentsJson, parseMulticaTargetsJson, parseMulticaTokenSource } from "./multica-types.ts";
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

  // findAgentReplyAfter ignores outbound marker, ignores other authors, matches target agent reply
  const found = findAgentReplyAfter({
    afterCommentId: "12345678-1234-4123-8123-1234567890ab",
    afterCreatedAt: "2026-12-31T13:00:00Z",
    expectedAgentUuid: AGENT_OMPI.agentId,
    comments: [
      { id: "12345678-1234-4123-8123-1234567890ab", author_type: "member", author_id: "u1", content: "hi <!-- getbb-dispatch:mcd_1 -->", created_at: "2026-12-31T13:00:00Z" },
      { id: "22345678-1234-4123-8123-1234567890ab", author_type: "agent", author_id: AGENT_AGY.agentId, content: "wrong agent", created_at: "2026-12-31T13:00:05Z" },
      { id: "32345678-1234-4123-8123-1234567890ab", author_type: "agent", author_id: AGENT_OMPI.agentId, content: "All checks passed.", created_at: "2026-12-31T13:00:10Z" },
    ],
  });
  assert.deepEqual(found, { id: "32345678-1234-4123-8123-1234567890ab", content: "All checks passed.", createdAt: "2026-12-31T13:00:10Z" });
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
