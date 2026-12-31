import assert from "node:assert/strict";
import test from "node:test";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { PLUGIN_MIGRATIONS } from "./reconcile.ts";
import plugin from "./server.ts";

const ASSISTANTS_JSON = JSON.stringify([
  {
    id: "reviewer",
    name: "External-Reviewer",
    description: "External review assistant",
    aliases: ["External-Reviewer", "Reviewer"],
    replyHeader: "[From: Reviewer]",
  },
  {
    id: "ops",
    name: "Ops-Helper",
    description: "External ops assistant",
    aliases: ["Ops-Helper", "Ops"],
    replyHeader: "[From: Ops]",
  },
]);

type TimelineRow = {
  kind: "conversation";
  id: string;
  role: string;
  messageSeq: number;
  createdAt: number;
  text: string;
};

async function createTestHarness(overrides: {
  threads?: Record<string, ReturnType<typeof makeThreadResponse>>;
  timelines?: Record<string, { maxSeq: number; rows: TimelineRow[] }>;
  queuedByThread?: Record<string, Array<ReturnType<typeof makeQueueEntry>>>;
  onSend?: (args: Record<string, unknown>) => Promise<unknown>;
} = {}) {
  const threads = overrides.threads ?? {};
  const timelines = overrides.timelines ?? {};
  const queuedByThread = overrides.queuedByThread ?? {};

  const sdkOverrides = {
    projects: {
      list: async () => [{ id: "proj_1", name: "Demo Project" }],
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) => {
        const found = threads[threadId];
        if (!found) {
          throw new experimental_BbHttpError({
            status: 404,
            code: "thread_not_found",
            message: "Thread not found",
            body: { code: "thread_not_found" },
          });
        }
        return found;
      },
      timeline: async ({ threadId }: { threadId: string }) => {
        const tl = timelines[threadId] ?? { maxSeq: 0, rows: [] };
        return { maxSeq: tl.maxSeq, rows: tl.rows };
      },
      queuedMessages: {
        list: async ({ threadId }: { threadId: string }) => queuedByThread[threadId] ?? [],
      },
      send: async (args: Record<string, unknown>) => {
        if (overrides.onSend) return overrides.onSend(args);
        return { ok: true, delivery: "sent", messageSequence: 1 };
      },
    },
  };

  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      mentionLabel: "External Assistants",
      assistants: ASSISTANTS_JSON,
    },
    sdk: sdkOverrides as never,
  });

  await plugin(host.bb);
  return host;
}

async function fetchJson(
  host: Awaited<ReturnType<typeof createTestHarness>>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await host.harness.behavior.fetchHttp(method, path, {
    ...(body !== undefined
      ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } }
      : {}),
  });
  return { status: res.status, data: (await res.json()) as Record<string, unknown> };
}

test("queued reply is NOT marked replied on queue acceptance and stays unreplied when cancelled", async () => {
  const thr = makeThreadResponse({ id: "thr_qcancel", projectId: "proj_1", title: "Cancel Test" });
  const queuedEntry = makeQueueEntry({
    id: "qmsg_cancel_1",
    threadId: thr.id,
    originPluginId: "assistant-mentions",
    waitingOn: { kind: "thread-busy" },
  });
  const host = await createTestHarness({
    threads: { [thr.id]: thr },
    timelines: { [thr.id]: { maxSeq: 5, rows: [] } },
    queuedByThread: { [thr.id]: [queuedEntry] },
    onSend: async () => ({ ok: true, delivery: "queued", queuedMessage: queuedEntry }),
  });

  try {
    const dispatchHook = host.harness.inspection.registrations.hooks["message.dispatch"];
    assert.ok(dispatchHook, "message.dispatch hook must be registered");
    const decision = await dispatchHook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: "Please check @External-Reviewer", blocks: [{ type: "text", text: "Please check @External-Reviewer", mentions: [] }] },
      }),
    );
    assert.deepEqual(decision, { action: "proceed" });

    const list1 = await fetchJson(host, "GET", "/claims?recipient=reviewer");
    const claims1 = list1.data.claims as Array<Record<string, unknown>>;
    assert.equal(claims1.length, 1);
    const claimId = String(claims1[0].id);

    const replyRes = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      claimId,
      text: "Queued answer that will be cancelled",
      mode: "queue-if-active",
    });
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.data.delivery, "queued");
    assert.equal(replyRes.data.queuedMessageId, "qmsg_cancel_1");
    assert.equal(replyRes.data.messageSequence, null);
    assert.equal(replyRes.data.markedClaims, 0);

    // While sitting in the queue, claim MUST remain unreplied
    const whileQueued = await fetchJson(host, "GET", `/claim?id=${claimId}`);
    assert.equal((whileQueued.data.claim as Record<string, unknown>).repliedAt, null);
    assert.equal((whileQueued.data.claim as Record<string, unknown>).replySeq, null);

    // Cancel queued reply -> claim MUST stay unreplied
    await host.harness.behavior.emitThreadEvent("message.cancelled", { entry: queuedEntry });
    const afterCancel = await fetchJson(host, "GET", `/claim?id=${claimId}`);
    assert.equal((afterCancel.data.claim as Record<string, unknown>).repliedAt, null);
    assert.equal((afterCancel.data.claim as Record<string, unknown>).replySeq, null);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("queued reply reconciles on message.dispatched ONLY after matching timeline row > minSeq (including grouped replies)", async () => {
  const thr = makeThreadResponse({ id: "thr_qdisp", projectId: "proj_1", title: "Dispatch Test" });
  const queuedEntry = makeQueueEntry({
    id: "qmsg_disp_1",
    threadId: thr.id,
    originPluginId: "assistant-mentions",
    waitingOn: { kind: "thread-busy" },
  });
  const timelines: Record<string, { maxSeq: number; rows: TimelineRow[] }> = {
    [thr.id]: {
      maxSeq: 10,
      rows: [
        // Older identical text BEFORE queueing must NOT falsely count as delivery of the new queued reply
        {
          kind: "conversation",
          id: "msg_old",
          role: "user",
          messageSeq: 8,
          createdAt: 1798500000000,
          text: "[From: Reviewer] Looks good.",
        },
      ],
    },
  };
  const host = await createTestHarness({
    threads: { [thr.id]: thr },
    timelines,
    onSend: async () => ({ ok: true, delivery: "queued", queuedMessage: queuedEntry }),
  });

  try {
    const dispatchHook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await dispatchHook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: "Re-check @External-Reviewer", blocks: [{ type: "text", text: "Re-check @External-Reviewer", mentions: [] }] },
      }),
    );
    const claims = ((await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>);
    const claimId = String(claims[0].id);

    const replyRes = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      claimId,
      text: "Looks good.",
      mode: "queue-if-active",
    });
    assert.equal(replyRes.status, 200);
    assert.equal(replyRes.data.delivery, "queued");
    assert.equal(replyRes.data.markedClaims, 0);

    // Fire message.dispatched BEFORE the new row exists in timeline -> must NOT falsely match seq 8!
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: queuedEntry });
    const beforeTimeline = await fetchJson(host, "GET", `/claim?id=${claimId}`);
    assert.equal((beforeTimeline.data.claim as Record<string, unknown>).repliedAt, null);
    assert.equal((beforeTimeline.data.claim as Record<string, unknown>).replySeq, null);

    // Regression: thread.idle fires while queuedEntry is already claimed/in-flight (hidden from queuedMessages.list)
    // and not yet appended to timeline -> must NOT drop pending_replies before message.dispatched arrives!
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thr,
      lastAssistantText: "Turn 1 finished cleanly.",
    });
    const duringDrain = await fetchJson(host, "GET", `/claim?id=${claimId}`);
    assert.equal((duringDrain.data.claim as Record<string, unknown>).repliedAt, null);

    // Now the dispatched reply lands in timeline (grouped with another queued message) at seq 14 > minSeq 10
    const deliveredAtMs = 1798600000000;
    timelines[thr.id] = {
      maxSeq: 14,
      rows: [
        ...timelines[thr.id].rows,
        {
          kind: "conversation",
          id: "msg_new",
          role: "user",
          messageSeq: 14,
          createdAt: deliveredAtMs,
          text: "[From: Reviewer] Looks good.\n\nExtra queued note",
        },
      ],
    };
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: queuedEntry });

    const afterTimeline = await fetchJson(host, "GET", `/claim?id=${claimId}`);
    const dto = afterTimeline.data.claim as Record<string, unknown>;
    assert.equal(dto.repliedAt, new Date(deliveredAtMs).toISOString());
    assert.equal(dto.replySeq, 14);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("queued replies reconcile accurately across plugin reload / server restart", async () => {
  const thrStillQueued = makeThreadResponse({ id: "thr_r1", projectId: "proj_1", title: "Restart Queued" });
  const thrLost = makeThreadResponse({ id: "thr_r2", projectId: "proj_1", title: "Restart Lost" });
  const thrLanded = makeThreadResponse({ id: "thr_r3", projectId: "proj_1", title: "Restart Landed" });

  const q1 = makeQueueEntry({ id: "qmsg_r1", threadId: thrStillQueued.id, originPluginId: "assistant-mentions" });
  const q2 = makeQueueEntry({ id: "qmsg_r2", threadId: thrLost.id, originPluginId: "assistant-mentions" });
  const q3 = makeQueueEntry({ id: "qmsg_r3", threadId: thrLanded.id, originPluginId: "assistant-mentions" });
  const queueByReplyThread: Record<string, ReturnType<typeof makeQueueEntry>> = {
    [thrStillQueued.id]: q1,
    [thrLost.id]: q2,
    [thrLanded.id]: q3,
  };

  const timelines: Record<string, { maxSeq: number; rows: TimelineRow[] }> = {
    [thrStillQueued.id]: { maxSeq: 3, rows: [] },
    [thrLost.id]: { maxSeq: 3, rows: [] },
    [thrLanded.id]: { maxSeq: 3, rows: [] },
  };
  const queuedByThread: Record<string, Array<ReturnType<typeof makeQueueEntry>>> = {
    [thrStillQueued.id]: [q1],
    [thrLost.id]: [q2],
    [thrLanded.id]: [q3],
  };

  let host = await createTestHarness({
    threads: {
      [thrStillQueued.id]: thrStillQueued,
      [thrLost.id]: thrLost,
      [thrLanded.id]: thrLanded,
    },
    timelines,
    queuedByThread,
    onSend: async (args) => ({
      ok: true,
      delivery: "queued",
      queuedMessage: queueByReplyThread[String(args.threadId)],
    }),
  });

  try {
    const dispatchHook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    for (const thr of [thrStillQueued, thrLost, thrLanded]) {
      await dispatchHook(
        makeMessageDispatchHookContext({
          thread: thr,
          input: { text: `Check ${thr.id} @External-Reviewer`, blocks: [{ type: "text", text: `Check ${thr.id} @External-Reviewer`, mentions: [] }] },
        }),
      );
    }

    const claimsBefore = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    const byThread = new Map(claimsBefore.map((c) => [String(c.threadId), String(c.id)]));

    for (const thr of [thrStillQueued, thrLost, thrLanded]) {
      const res = await fetchJson(host, "POST", "/reply", {
        threadId: thr.id,
        assistant: "reviewer",
        claimId: byThread.get(thr.id),
        text: `Reply for ${thr.id}`,
        mode: "queue-if-active",
      });
      assert.equal(res.data.delivery, "queued");
      assert.equal(res.data.markedClaims, 0);
    }

    // Simulate downtime state before reload:
    // - thr_r1: q1 STILL waiting in queue
    // - thr_r2: q2 vanished from queue and NEVER landed in timeline
    // - thr_r3: q3 drained during downtime and landed in timeline at seq 33
    queuedByThread[thrLost.id] = [];
    queuedByThread[thrLanded.id] = [];
    timelines[thrLanded.id] = {
      maxSeq: 33,
      rows: [
        {
          kind: "conversation",
          id: "msg_r3",
          role: "user",
          messageSeq: 33,
          createdAt: 1798600001000,
          text: `[From: Reviewer] Reply for ${thrLanded.id}`,
        },
      ],
    };

    // Reload plugin against the same persisted SQLite database
    const reloaded = await host.harness.lifecycle.reload(plugin);
    host = { bb: reloaded.bb, harness: reloaded.harness } as typeof host;
    const svc = host.harness.behavior.runService("pending-reply-reconciler");
    await svc.done;

    const c1AfterReload = ((await fetchJson(host, "GET", `/claim?id=${byThread.get(thrStillQueued.id)}`)).data.claim) as Record<string, unknown>;
    const c2AfterReload = ((await fetchJson(host, "GET", `/claim?id=${byThread.get(thrLost.id)}`)).data.claim) as Record<string, unknown>;
    const c3AfterReload = ((await fetchJson(host, "GET", `/claim?id=${byThread.get(thrLanded.id)}`)).data.claim) as Record<string, unknown>;

    assert.equal(c1AfterReload.repliedAt, null, "still-queued reply must remain unreplied after reload");
    assert.equal(c2AfterReload.repliedAt, null, "dropped queued reply must remain unreplied after reload");
    assert.equal(c3AfterReload.repliedAt, new Date(1798600001000).toISOString(), "dispatched-during-downtime reply must reconcile");
    assert.equal(c3AfterReload.replySeq, 33);

    // Later q1 finally dispatches after reload -> must reconcile!
    queuedByThread[thrStillQueued.id] = [];
    timelines[thrStillQueued.id] = {
      maxSeq: 21,
      rows: [
        {
          kind: "conversation",
          id: "msg_r1",
          role: "user",
          messageSeq: 21,
          createdAt: 1798600002000,
          text: `[From: Reviewer] Reply for ${thrStillQueued.id}`,
        },
      ],
    };
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: q1 });

    const c1Final = ((await fetchJson(host, "GET", `/claim?id=${byThread.get(thrStillQueued.id)}`)).data.claim) as Record<string, unknown>;
    assert.equal(c1Final.repliedAt, new Date(1798600002000).toISOString());
    assert.equal(c1Final.replySeq, 21);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("bot test: chip + alias for A produce one claim across reload and drained queue re-attempt", async () => {
  const thr = makeThreadResponse({ id: "thr_chip", projectId: "proj_1", title: "Chip + Alias" });
  let host = await createTestHarness({ threads: { [thr.id]: thr } });

  try {
    const blocks = [
      {
        type: "text" as const,
        text: "@External-Reviewer please also check @Reviewer",
        mentions: [
          {
            start: 0,
            end: 18,
            resource: {
              kind: "plugin" as const,
              pluginId: "assistant-mentions",
              icon: null,
              itemId: "assistant:reviewer",
              label: "External-Reviewer",
            },
          },
        ],
      },
      {
        type: "text" as const,
        text: 'Context for @External-Reviewer (resolved by plugin "assistant-mentions"):\n\nAvoid echo loops: use [no-ping].',
        mentions: [],
      },
    ];
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    const now = Date.now();
    await hook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: blocks.map((b) => b.text).join("\n"), blocks },
      }),
    );

    const before = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    assert.equal(before.length, 1);

    // Drained re-attempt of the exact same queued user message must NOT create a duplicate claim
    await hook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: blocks.map((b) => b.text).join("\n"), blocks },
        queuedMessages: [makeQueueEntry({ id: "qmsg_user_chip_1", threadId: thr.id, createdAt: now + 50 })],
      }),
    );
    const afterDrain = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    assert.equal(afterDrain.length, 1);
    assert.equal(afterDrain[0].id, before[0].id);

    // Reload plugin against persisted SQLite -> still one claim
    const reloaded = await host.harness.lifecycle.reload(plugin);
    host = { bb: reloaded.bb, harness: reloaded.harness } as typeof host;
    const afterReload = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    assert.equal(afterReload.length, 1);
    assert.equal(afterReload[0].id, before[0].id);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("bot test: A's reply mentioning A and B creates only a B claim, and POST /reply binds claimId before sending", async () => {
  const thr = makeThreadResponse({ id: "thr_ab", projectId: "proj_1", title: "Handoff A to B" });
  const thrOther = makeThreadResponse({ id: "thr_other", projectId: "proj_1", title: "Other Thread" });
  let sendCalls = 0;
  let activeHost: Awaited<ReturnType<typeof createTestHarness>> | null = null;

  const host = await createTestHarness({
    threads: { [thr.id]: thr, [thrOther.id]: thrOther },
    onSend: async (args) => {
      sendCalls++;
      const inputBlocks = args.input as Array<{ type: "text"; text: string; mentions: [] }>;
      const text = inputBlocks.map((b) => b.text).join("\n");
      const hook = activeHost!.harness.inspection.registrations.hooks["message.dispatch"]!;
      await hook(
        makeMessageDispatchHookContext({
          thread: thr,
          originPluginId: "assistant-mentions",
          input: { text, blocks: inputBlocks },
        }),
      );
      return { ok: true, delivery: "sent", messageSequence: 7 };
    },
  });
  activeHost = host;

  try {
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: "Ping @External-Reviewer", blocks: [{ type: "text", text: "Ping @External-Reviewer", mentions: [] }] },
      }),
    );
    const initialClaims = (await fetchJson(host, "GET", "/claims")).data.claims as Array<Record<string, unknown>>;
    assert.equal(initialClaims.length, 1);
    const claimAId = String(initialClaims[0].id);

    // Mismatched claimId (nonexistent / wrong assistant / wrong thread) MUST fail BEFORE threads.send!
    const missing = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      claimId: "clm_doesnotexist",
      text: "Should not send",
    });
    assert.equal(missing.status, 404);
    assert.equal(sendCalls, 0);

    const wrongAssistant = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "ops",
      claimId: claimAId,
      text: "Wrong assistant for this claim",
    });
    assert.equal(wrongAssistant.status, 400);
    assert.equal(sendCalls, 0);

    const wrongThread = await fetchJson(host, "POST", "/reply", {
      threadId: thrOther.id,
      assistant: "reviewer",
      claimId: claimAId,
      text: "Wrong thread for this claim",
    });
    assert.equal(wrongThread.status, 400);
    assert.equal(sendCalls, 0);

    // Valid reply from A mentioning BOTH A (@External-Reviewer) and B (@Ops)
    const okReply = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      claimId: claimAId,
      text: "Checked @External-Reviewer item, handing off to @Ops",
    });
    assert.equal(okReply.status, 200);
    assert.equal(sendCalls, 1);
    assert.equal(okReply.data.delivery, "sent");
    assert.equal(okReply.data.messageSequence, 7);
    assert.equal(okReply.data.markedClaims, 1);

    const allClaims = (await fetchJson(host, "GET", "/claims")).data.claims as Array<Record<string, unknown>>;
    assert.equal(allClaims.length, 2, "must have original A claim + one B claim only");
    assert.deepEqual(
      allClaims.map((c) => c.recipientId),
      ["reviewer", "ops"],
    );
    assert.equal(allClaims[0].replySeq, 7);
    assert.ok(allClaims[0].repliedAt);
    assert.equal(allClaims[1].repliedAt, null);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("bot test: all HTTP routes require token auth and thread.idle anchors permalink to matching timeline row", async () => {
  const thr = makeThreadResponse({ id: "thr_link", projectId: "proj_1", title: "Permalink Match" });
  const host = await createTestHarness({
    threads: { [thr.id]: thr },
    timelines: {
      [thr.id]: {
        maxSeq: 15,
        rows: [
          { kind: "conversation", id: "m1", role: "assistant", messageSeq: 11, createdAt: 1798600000000, text: "Target review note @Ops" },
          { kind: "conversation", id: "m2", role: "assistant", messageSeq: 15, createdAt: 1798600005000, text: "Later unrelated assistant note" },
        ],
      },
    },
  });

  try {
    const routes = host.harness.inspection.registrations.httpRoutes;
    assert.equal(routes.length, 12);
    for (const r of routes) {
      assert.equal(r.auth, "token", `route ${r.method} ${r.path} must use token auth`);
    }

    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thr,
      lastAssistantText: "Target review note @Ops",
    });

    const claims = (await fetchJson(host, "GET", "/claims?recipient=ops")).data.claims as Array<Record<string, unknown>>;
    assert.equal(claims.length, 1);
    assert.equal(claims[0].permalink, "https://bb.example.com/projects/proj_1/threads/thr_link#msg=11");
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("queued reply without claimId snapshots only pre-existing claims, and null messageSequence or thread.deleted never falsely marks replied", async () => {
  const thr = makeThreadResponse({ id: "thr_snap", projectId: "proj_1", title: "Snapshot & Null Seq" });
  const thrDel = makeThreadResponse({ id: "thr_del", projectId: "proj_1", title: "Deleted Thread" });
  const qSnap = makeQueueEntry({ id: "qmsg_snap_1", threadId: thr.id, originPluginId: "assistant-mentions" });
  const qDel = makeQueueEntry({ id: "qmsg_del_1", threadId: thrDel.id, originPluginId: "assistant-mentions" });
  const timelines: Record<string, { maxSeq: number; rows: TimelineRow[] }> = {
    [thr.id]: { maxSeq: 2, rows: [] },
    [thrDel.id]: { maxSeq: 2, rows: [] },
  };
  let sendMode: "queued-snap" | "null-seq" | "queued-del" = "queued-snap";
  const host = await createTestHarness({
    threads: { [thr.id]: thr, [thrDel.id]: thrDel },
    timelines,
    onSend: async () => {
      if (sendMode === "queued-snap") return { ok: true, delivery: "queued", queuedMessage: qSnap };
      if (sendMode === "queued-del") return { ok: true, delivery: "queued", queuedMessage: qDel };
      return { ok: true, delivery: "sent", messageSequence: null };
    },
  });

  try {
    const hook = host.harness.inspection.registrations.hooks["message.dispatch"]!;
    await hook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: "First ask @External-Reviewer", blocks: [{ type: "text", text: "First ask @External-Reviewer", mentions: [] }] },
      }),
    );
    const claims1 = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    const firstClaimId = String(claims1[0].id);

    // Queue reply WITHOUT claimId -> snapshots [firstClaimId]
    sendMode = "queued-snap";
    const qRes = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      text: "Answer to first ask",
    });
    assert.equal(qRes.data.delivery, "queued");
    assert.equal(qRes.data.markedClaims, 0);
    assert.equal(qRes.data.pendingClaims, 1);

    // Second mention arrives AFTER the reply was queued
    await hook(
      makeMessageDispatchHookContext({
        thread: thr,
        input: { text: "Second ask @External-Reviewer", blocks: [{ type: "text", text: "Second ask @External-Reviewer", mentions: [] }] },
      }),
    );
    const claims2 = (await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>;
    assert.equal(claims2.length, 2);
    const secondClaimId = String(claims2[1].id);

    // First queued reply dispatches -> ONLY firstClaimId is marked replied, secondClaimId stays open!
    timelines[thr.id] = {
      maxSeq: 9,
      rows: [
        { kind: "conversation", id: "m_snap", role: "user", messageSeq: 9, createdAt: 1798600010000, text: "[From: Reviewer] Answer to first ask" },
      ],
    };
    await host.harness.behavior.emitThreadEvent("message.dispatched", { entry: qSnap });

    const c1 = ((await fetchJson(host, "GET", `/claim?id=${firstClaimId}`)).data.claim) as Record<string, unknown>;
    const c2 = ((await fetchJson(host, "GET", `/claim?id=${secondClaimId}`)).data.claim) as Record<string, unknown>;
    assert.equal(c1.replySeq, 9);
    assert.ok(c1.repliedAt);
    assert.equal(c2.repliedAt, null, "claim created after queueing must NOT be marked by older queued reply");

    // Sent with null messageSequence must NOT mark claim replied
    sendMode = "null-seq";
    const nullSeqRes = await fetchJson(host, "POST", "/reply", {
      threadId: thr.id,
      assistant: "reviewer",
      claimId: secondClaimId,
      text: "No-op send",
    });
    assert.equal(nullSeqRes.data.delivery, "sent");
    assert.equal(nullSeqRes.data.messageSequence, null);
    assert.equal(nullSeqRes.data.markedClaims, 0);
    const c2AfterNull = ((await fetchJson(host, "GET", `/claim?id=${secondClaimId}`)).data.claim) as Record<string, unknown>;
    assert.equal(c2AfterNull.repliedAt, null);

    // Thread deleted while reply is queued -> pending cleared, claim stays unreplied
    await hook(
      makeMessageDispatchHookContext({
        thread: thrDel,
        input: { text: "Check before delete @External-Reviewer", blocks: [{ type: "text", text: "Check before delete @External-Reviewer", mentions: [] }] },
      }),
    );
    const delClaims = ((await fetchJson(host, "GET", "/claims?recipient=reviewer")).data.claims as Array<Record<string, unknown>>).filter(
      (c) => c.threadId === thrDel.id,
    );
    const delClaimId = String(delClaims[0].id);
    sendMode = "queued-del";
    await fetchJson(host, "POST", "/reply", {
      threadId: thrDel.id,
      assistant: "reviewer",
      claimId: delClaimId,
      text: "Will vanish with thread",
    });
    await host.harness.behavior.emitThreadEvent("thread.deleted", { thread: { ...thrDel, deletedAt: Date.now() } });
    const delClaimAfter = ((await fetchJson(host, "GET", `/claim?id=${delClaimId}`)).data.claim) as Record<string, unknown>;
    assert.equal(delClaimAfter.repliedAt, null);
    assert.equal(delClaimAfter.replySeq, null);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});

test("in-place upgrade from v0.5.0 SQLite schema (migrations 0..4) preserves existing claims", async () => {
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      mentionLabel: "External Assistants",
      assistants: ASSISTANTS_JSON,
    },
    sdk: {
      projects: { list: async () => [] },
      threads: {
        get: async () => makeThreadResponse({ id: "thr_up" }),
        timeline: async () => ({ maxSeq: 0, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
      },
    } as never,
  });

  try {
    // Seed v0.5.0 schema (first 5 migrations) + pre-existing claim row
    const db = host.bb.storage.database();
    host.bb.storage.migrate(db, [...PLUGIN_MIGRATIONS.slice(0, 5)]);
    db.prepare(
      `INSERT INTO claims (
        id, dedupe_key, recipient_id, recipient_name, matched_alias,
        source_kind, author_kind, author_id, project_id, project_name,
        thread_id, thread_title, permalink, snippet, created_at, replied_at, reply_seq
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "clm_legacy_1", "legacy:key", "reviewer", "External-Reviewer", "@Reviewer",
      "message.dispatch", "user", null, "proj_1", "Demo",
      "thr_up", "Legacy", "https://bb.example.com/projects/proj_1/threads/thr_up",
      "Legacy ping", "2026-12-29T00:00:00.000Z", "2026-12-29T00:01:00.000Z", 5,
    );

    // Upgrade to v0.5.1 in place via reload on the same SQLite DB
    const upgraded = await host.harness.lifecycle.reload(plugin);
    const res = await upgraded.harness.behavior.fetchHttp("GET", "/claim?id=clm_legacy_1");
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; claim: Record<string, unknown> };
    assert.equal(body.claim.id, "clm_legacy_1");
    assert.equal(body.claim.replySeq, 5);
    await upgraded.harness.lifecycle.dispose();
  } catch (err) {
    await host.harness.lifecycle.dispose();
    throw err;
  }
});

test("composer @ autocomplete searches by section label, description, name, and aliases", async () => {
  const host = createFakePluginHost({
    pluginId: "assistant-mentions",
    appUrl: "https://bb.example.com",
    settings: {
      publicUrl: "https://bb.example.com",
      mentionLabel: "External Assistants",
      assistants: JSON.stringify([
        { id: "claude-code", name: "Claude Code", description: "Local Claude Code CLI bridge", aliases: ["Claude Code", "Claude"] },
        { id: "codex", name: "Codex", description: "Local Codex CLI bridge", aliases: ["Codex"] },
        { id: "duet", name: "Duet", description: "External assistant via HTTP bridge", aliases: ["Duet"] },
        { id: "dots", name: "Dots", description: "External assistant via HTTP bridge", aliases: ["Dots"] },
        { id: "grok", name: "Grok", description: "External assistant via HTTP bridge", aliases: ["Grok", "GrokBot"] },
      ]),
    },
    sdk: {
      projects: { list: async () => [] },
      threads: {
        get: async () => makeThreadResponse({ id: "thr_s" }),
        timeline: async () => ({ maxSeq: 0, rows: [] }),
        queuedMessages: { list: async () => [] },
        send: async () => ({ ok: true, delivery: "sent", messageSequence: 1 }),
      },
    } as never,
  });
  try {
    await plugin(host.bb);
    const provider = host.harness.inspection.registrations.mentionProviders.find((p) => p.id === "assistant");
    assert.ok(provider, "mention provider must be registered");
    const ctx = (query: string) => ({
      query,
      trigger: "@" as const,
      projectId: "proj_1",
      threadId: "thr_s",
      experimental_signal: new AbortController().signal,
    });
    const allByLabel = await provider.search(ctx("assistant"));
    assert.equal(allByLabel.length, 5, "@assistant should list all 5 configured assistants");
    const httpOnly = await provider.search(ctx("http"));
    assert.deepEqual(httpOnly.map((i) => i.id).sort(), ["dots", "duet", "grok"]);
    const single = await provider.search(ctx("grokbot"));
    assert.deepEqual(single.map((i) => i.id), ["grok"]);
  } finally {
    await host.harness.lifecycle.dispose();
  }
});
