import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import operations from "../../src/compat/canary-operations.cjs";
import {
  probeCapabilities,
  certifiedCapabilities,
  checkExecutionOperation,
  verifyFullAccess,
} from "../../src/compat/capability-checks.mjs";

test("Codex validation overrides desktop model defaults with Terra / low and verifies readback", async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'canary-model-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  let selected, observed={latestModel:'gpt-6.1-terra',latestReasoningEffort:'low'},starts=0;
  const config={root,app:'codex',runId:'model-test',adapterRoot:root,expiresAt:Date.now()+10000};
  const req=name=>name===path.join(root,'execution-policy.cjs') ? {nativePermissions:()=>({}),nativeConfig:()=>({})} : createRequire(import.meta.url)(name);
  const fixture=()=>{
    const ops=operations(config,req);
    ops.bound({}, {
      settings:{},
      startConversation:async args=>{starts++;selected=args;return {status:'created',conversationId:'dedicated'};},
      readThread:async()=>({thread:{id:'dedicated',cwd:path.join(root,'runtime/canary-workspaces/model-test/codex')}}),
      getConversation:()=>observed,
    });
    return ops;
  };
  const evidence=await fixture().codex('create');
  assert.equal(selected.collaborationMode.settings.model,'gpt-6.1-terra');
  assert.equal(selected.collaborationMode.settings.reasoning_effort,'low');
  assert.equal(evidence.model,'gpt-6.1-terra');
  assert.equal(evidence.reasoningEffort,'low');
  observed={latestModel:'gpt-6.1-sol',latestReasoningEffort:'high'};
  const mismatch=fixture();
  await assert.rejects(mismatch.codex('create'),/did not confirm gpt-6.1-terra/);
  await assert.rejects(mismatch.codex('create'),/already attempted/);
  assert.equal(starts,2);
});

test("a failed creation excludes permissions, but an independent reload still runs", async () => {
  const calls = [],
    updates = [];
  const checks = await probeCapabilities(
    "codex",
    async (method) => {
      calls.push(method);
      if (method === "create") throw Error("Outcome unknown");
      return {
        threadId: "dedicated",
        server: "desktop-bridge",
        verified: "tool-call",
      };
    },
    async () => {},
    (checks) => updates.push(structuredClone(checks)),
  );
  assert.deepEqual(calls, ["create", "mcp"]);
  assert.equal(updates[0].create.status, "attempting");
  assert.deepEqual(certifiedCapabilities("codex", checks), [
    "read",
    "send",
    "mcp",
  ]);
  assert.equal(checks.permissions.status, "skipped");
});
test("full access needs local opt-in, verified permission methods and native readback", () => {
  const full = { sandboxMode: "danger-full-access", approvalPolicy: "never", writableRoots: [] };
  const caps = ["create", "permissions"];
  assert.throws(() => checkExecutionOperation(caps, "create", full), { code: "CAPABILITY_UNSUPPORTED" });
  assert.throws(() => checkExecutionOperation(["create"], "create", full, true), { code: "CAPABILITY_UNSUPPORTED" });
  assert.throws(() => checkExecutionOperation(caps, "prepare", { ...full, approvalPolicy: "on-request" }, true), { code: "CAPABILITY_UNSUPPORTED" });
  assert.throws(() => checkExecutionOperation(caps, "set_permissions", { ...full, writableRoots: ["extra"] }, true), { code: "CAPABILITY_UNSUPPORTED" });
  checkExecutionOperation(caps, "create", full, true);
  checkExecutionOperation(caps, "prepare", full, true);
  checkExecutionOperation(caps, "set_permissions", full, true);
  const execution = { nextTurnPermissions: full };
  const created = { threadId: "new-chat", execution };
  assert.equal(verifyFullAccess("create", created), created);
  assert.equal(verifyFullAccess("prepare", execution), execution);
  assert.equal(verifyFullAccess("set_permissions", { nativeExecution: execution }).nativeExecution, execution);
  assert.throws(() => verifyFullAccess("create", { threadId: "new-chat" }), {
    code: "EXECUTION_READBACK_MISMATCH", createdThreadId: "new-chat",
  });
});
test("verified permission changes only apply within the accepted sandbox modes", () => {
  const input = {
    sandboxMode: "workspace-write",
    approvalPolicy: "on-request",
    writableRoots: [],
  };
  assert.throws(
    () => checkExecutionOperation(["create"], "set_permissions", input),
    { code: "CAPABILITY_UNSUPPORTED" },
  );
  checkExecutionOperation(["create", "fullAccess"], "create", {
    sandboxMode: "danger-full-access", approvalPolicy: "never", writableRoots: [],
  });
  assert.throws(() => checkExecutionOperation(["create", "permissions"], "create", {
    sandboxMode: "danger-full-access", approvalPolicy: "never", writableRoots: [],
  }), { code: "CAPABILITY_UNSUPPORTED" });
  const caps = ["create", "permissions"];
  checkExecutionOperation(caps, "set_permissions", input);
  for (const override of [
    { sandboxMode: "danger-full-access" },
    { approvalPolicy: "never" },
    { writableRoots: ["elsewhere"] },
  ]) {
    assert.throws(
      () => checkExecutionOperation(caps, "prepare", { ...input, ...override }),
      { code: "CAPABILITY_UNSUPPORTED" },
    );
  }
  assert.throws(
    () =>
      certifiedCapabilities("codex", {
        permissions: { status: "passed", evidence: { threadId: "x" } },
      }),
    /restoration/,
  );
});
test("an automatically prepared validation chat supplies creation evidence without another write", async () => {
  const fixture = { threadId: "new-chat", cwd: "isolated-workspace" };
  const calls = [];
  const checks = await probeCapabilities("codex", async method => {
    calls.push(method);
    if (method === "mcp") throw Error("DEFERRED: protected desktop chat");
    return { threadId: fixture.threadId, changed: "workspace-write", restored: "read-only" };
  }, async () => {}, () => {}, fixture);
  assert.deepEqual(calls, ["permissions", "fullAccess", "mcp", "archive"]);
  assert.deepEqual(checks.create.evidence, fixture);
  assert.deepEqual(certifiedCapabilities("codex", checks), ["read", "send", "create", "permissions"]);
});
test("Claude can create a validation chat without a previous session or touching protected chats", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-create-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "runtime/router"), { recursive: true });
  fs.writeFileSync(path.join(root, "runtime/router/protected-threads.json"), JSON.stringify({ threadIds: ["protected"] }));
  const fixture = operations({ root, app: "claude", runId: "new", expiresAt: Date.now() + 10000 }, createRequire(import.meta.url));
  const cwd = path.join(root, "runtime", "canary-workspaces", "claude");
  let starts = 0;
  const renderer = async (method, args) => {
    if (method === "getSessionList") return { sessions: [{ sessionId: "protected", model: "haiku-test" }] };
    if (method === "start") {
      starts++;
      assert.equal(args[0].cwd, cwd);
      // Pre-approves only the bridge receipt tools; never a permission mode.
      assert.equal(args[0].permissionMode, undefined);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, ".claude/settings.json"), "utf8")), {
        permissions: { allow: ["mcp__desktop-bridge__bridge_self", "mcp__desktop-bridge__bridge_ack", "mcp__desktop-bridge__bridge_reply"] },
      });
      // Never borrows the model of another open chat (here a protected one).
      assert.equal(args[0].model, "claude-haiku-5-5");
      assert.match(args[0].message, /bridge_ack and, when requested, bridge_reply/);
      return { sessionId: "new-chat" };
    }
    assert.equal(method, "getSession");
    assert.deepEqual(args, ["new-chat"]);
    return { sessionId: "new-chat", cwd };
  };
  assert.deepEqual(await fixture.claude("create", renderer, null, null), { threadId: "new-chat", cwd, model: "claude-haiku-5-5" });
  assert.equal(fixture.threadId(), "new-chat");
  await assert.rejects(fixture.claude("create", renderer, null, null), /already attempted/);
  assert.equal(starts, 1);
});
test("Codex reload requires idle, unprotected chats and a successful tool call on the exact test chat", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-reload-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapterRoot = path.join(root, "adapter");
  fs.mkdirSync(adapterRoot);
  fs.writeFileSync(
    path.join(adapterRoot, "helper-binding.cjs"),
    "exports.loadedThreadIds=async()=>['dedicated']",
  );
  fs.writeFileSync(
    path.join(adapterRoot, "execution-policy.cjs"),
    "module.exports={}",
  );
  const config = {
    app: "codex",
    root,
    adapterRoot,
    threadId: "dedicated",
    runId: "fixture",
    expiresAt: Date.now() + 60_000,
  };
  const dir = path.join(root, "runtime/router");
  fs.mkdirSync(dir, { recursive: true });
  const protection = path.join(dir, "protected-threads.json");
  const req = createRequire(import.meta.url);
  let reloads = 0,
    busy = false,
    reported = "dedicated";
  const connection = {
    sendAppServerRequest: async (name) => {
      if (name === "config/mcpServer/reload") {
        reloads++;
        return {};
      }
      if (name === "mcpServerStatus/list")
        return {
          data: [{ name: "desktop-bridge", tools: { bridge_self: {} } }],
        };
      return {
        content: [
          {
            text: JSON.stringify({
              app: "codex",
              threadId: reported,
              worker: { status: "current" },
            }),
          },
        ],
      };
    },
  };
  const run = () => {
    const ops = operations(config, req);
    ops.bound(connection, {
      readThread: async () => ({
        thread: { status: { type: busy ? "active" : "idle" } },
      }),
      getThreadExecutionState: () => ({}),
      getConversation: () => ({}),
    });
    return ops.codex("mcp");
  };
  fs.writeFileSync(protection, JSON.stringify({ threadIds: ["protected"] }));
  await assert.rejects(run, /protected/);
  fs.writeFileSync(protection, JSON.stringify({ threadIds: [] }));
  busy = true;
  await assert.rejects(run, /active/);
  assert.equal(reloads, 0);
  busy = false;
  reported = "other";
  await assert.rejects(run, /lookup/);
  reported = "dedicated";
  assert.equal((await run()).verified, "tool-call");
});
test("Claude queued reconnect and an unconfirmed connection never grant the capability", async () => {
  const config = {
    app: "claude",
    root: os.tmpdir(),
    runId: "fixture",
    threadId: "dedicated",
    expiresAt: Date.now() + 60_000,
  };
  const go = (response, status) =>
    operations(config, createRequire(import.meta.url)).claude(
      "mcp",
      async () => response,
      {
        sessions: new Map([
          [
            "dedicated",
            {
              query: {
                mcpServerStatus: async () => [
                  { name: "desktop-bridge", status },
                ],
              },
            },
          ],
        ]),
      },
      {},
    );
  await assert.rejects(go({ queued: true }, "connected"), /DEFERRED/);
  await assert.rejects(go({}, "failed"), /not confirmed/);
  assert.equal((await go({}, "connected")).verified, "connected");
});

test("Claude archive capability verifies round-trip LocalSessions.archive/unarchive and archiveCleanup only touches run-created idle unprotected chats", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-claude-archive-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const routerDir = path.join(root, "runtime/router");
  fs.mkdirSync(routerDir, { recursive: true });
  const protectionFile = path.join(routerDir, "protected-threads.json");
  fs.writeFileSync(protectionFile, JSON.stringify({ threadIds: ["local_protected"] }));

  const ops = operations(
    { root, app: "claude", runId: "archrun1234", threadId: "local_user_supplied", expiresAt: Date.now() + 60_000 },
    createRequire(import.meta.url),
  );
  const cwd = path.join(root, "runtime/canary-workspaces/claude");
  const state = { isArchived: false, isRunning: false, turnRunning: false };
  const calls = [];
  const renderer = async (method, args) => {
    calls.push([method, args]);
    if (method === "getSessionList") return { sessions: [{ sessionId: "local_user_supplied", model: "claude-haiku-5-5" }] };
    if (method === "start") return { sessionId: "local_disposable" };
    if (method === "getSession") {
      if (args[0] !== "local_disposable") return { sessionId: args[0], isArchived: false };
      return { sessionId: "local_disposable", cwd, model: "claude-haiku-5-5", ...state };
    }
    if (method === "archive") {
      assert.equal(args[0], "local_disposable");
      state.isArchived = true;
      return {};
    }
    if (method === "unarchive") {
      assert.equal(args[0], "local_disposable");
      state.isArchived = false;
      return {};
    }
    throw Error("Unexpected method " + method);
  };

  const created = await ops.claude("create", renderer, { sessions: new Map() }, null);
  assert.deepEqual(ops.createdIds(), ["local_disposable"]);
  const archEvidence = await ops.claude("archive", renderer, { sessions: new Map() }, null);
  assert.deepEqual(archEvidence, {
    threadId: "local_disposable",
    archived: true,
    restored: true,
    method: "LocalSessions.archive",
  });
  assert.equal(state.isArchived, false);
  assert.deepEqual(
    certifiedCapabilities("claude", {
      create: { status: "passed", evidence: created },
      archive: { status: "passed", evidence: archEvidence },
    }),
    ["read", "send", "create", "archive"],
  );

  // Never archives a caller-supplied or unrelated chat ID.
  await assert.rejects(
    ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_user_supplied"),
    /not created by this validation run/,
  );

  // Refuses when protected or busy.
  fs.writeFileSync(protectionFile, JSON.stringify({ threadIds: ["local_disposable"] }));
  await assert.rejects(
    ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_disposable"),
    /protected/,
  );
  fs.writeFileSync(protectionFile, JSON.stringify({ threadIds: [] }));
  state.isRunning = true;
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => origSetTimeout(fn, 1);
  try {
    await assert.rejects(
      ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_disposable"),
      /busy/,
    );
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  // A pending approval on the renderer view (newer builds) or the live session (older) also defers.
  state.isRunning = false;
  state.pendingToolPermissions = [{ requestId: "r", toolName: "Bash" }];
  await assert.rejects(
    ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_disposable"),
    /busy/,
  );
  state.pendingToolPermissions = [];
  await assert.rejects(
    ops.claude("archiveCleanup", renderer, { sessions: new Map([["local_disposable", { pendingPermissionRequest: { id: "r" } }]]) }, null, "local_disposable"),
    /busy/,
  );

  // Archives cleanly when idle, even after validation window expiry, and is idempotent.
  const cleaned = await ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_disposable");
  assert.equal(cleaned.archived, true);
  assert.equal(state.isArchived, true);
  const again = await ops.claude("archiveCleanup", renderer, { sessions: new Map() }, null, "local_disposable");
  assert.equal(again.alreadyArchived, true);
});

test("Codex DesktopTools gates set_thread_archived on archive capability and probeCodexArchive verifies readback", async () => {
  const { DesktopTools } = await import("../../src/adapters/codex/native.mjs");
  const { probeCodexArchive } = await import("../../src/compat/certify.mjs");

  const guardedCaps = [];
  let archivedSet = new Set();
  const tools = new DesktopTools("\\\\.\\pipe\\unused", "caller-thread", {
    guardRuntime: async (_app, capability, fn) => {
      guardedCaps.push(capability);
      return fn({ binding: { activationEpoch: 1, generation: "gen-1" } });
    },
    windowGuard: async () => ({ checked: true, visible: true }),
  });
  tools.rpc = {
    close() {},
    request: async (method, params) => {
      if (method === "tools/list") {
        return {
          tools: [{ name: "set_thread_archived", inputSchema: { type: "object" } }],
        };
      }
      assert.equal(method, "tools/call");
      const { tool, arguments: args } = params;
      if (tool === "set_thread_archived") {
        if (args.archived) archivedSet.add(args.threadId);
        else archivedSet.delete(args.threadId);
        return { content: [{ text: JSON.stringify({ ok: true }) }] };
      }
      if (tool === "list_archived_threads") {
        return { content: [{ text: JSON.stringify({ threads: [...archivedSet].map((id) => ({ id, kind: "codex", hostId: "local" })) }) }] };
      }
      if (tool === "read_thread") {
        return { content: [{ text: JSON.stringify({ thread: { id: args.threadId, status: { type: "idle" } }, turns: [] }) }] };
      }
      throw Error("Unexpected tool " + tool);
    },
  };

  const id = "11111111-2222-3333-4444-555555555555";
  const channel = {
    call: async (method, arg) => {
      if (method === "createdIds") return [id];
      if (method === "idleCheck") {
        assert.equal(arg, id);
        return { threadId: id, idle: true };
      }
      throw Error("Unexpected channel method " + method);
    },
  };
  const evidence = await probeCodexArchive({
    threadId: id,
    channel,
    tools,
    protectedIds: () => [],
    sleepFn: async () => {},
  });
  assert.deepEqual(evidence, {
    threadId: id,
    archived: true,
    restored: true,
    method: "set_thread_archived",
  });
  assert.ok(guardedCaps.includes("archive"));
  assert.equal(archivedSet.has(id), false);
  assert.deepEqual(
    certifiedCapabilities("codex", {
      create: { status: "passed", evidence: { threadId: id, cwd: "D:/tmp" } },
      archive: { status: "passed", evidence },
    }),
    ["read", "send", "create", "archive"],
  );
});
test("idle-maintenance opt-in lets the Codex reload check observe protected chats but never reload while one is busy", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-reload-optin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapterRoot = path.join(root, "adapter");
  fs.mkdirSync(adapterRoot);
  fs.writeFileSync(path.join(adapterRoot, "helper-binding.cjs"), "exports.loadedThreadIds=async()=>['dedicated','protected']");
  fs.writeFileSync(path.join(adapterRoot, "execution-policy.cjs"), "module.exports={}");
  fs.mkdirSync(path.join(root, "runtime/router"), { recursive: true });
  fs.writeFileSync(path.join(root, "runtime/router/protected-threads.json"), JSON.stringify({ threadIds: ["protected"] }));
  let reloads = 0, protectedBusy = true;
  const connection = {
    sendAppServerRequest: async (name) => {
      if (name === "config/mcpServer/reload") { reloads++; return {}; }
      if (name === "mcpServerStatus/list") return { data: [{ name: "desktop-bridge", tools: { bridge_self: {} } }] };
      return { content: [{ text: JSON.stringify({ app: "codex", threadId: "dedicated", worker: { status: "current" } }) }] };
    },
  };
  const run = (idleProtectedMaintenance) => {
    const ops = operations({ app: "codex", root, adapterRoot, threadId: "dedicated", runId: "fixture",
      expiresAt: Date.now() + 60_000, idleProtectedMaintenance, idleSettleMs: 0 }, createRequire(import.meta.url));
    ops.bound(connection, {
      readThread: async (id) => ({ thread: { status: { type: id === "protected" && protectedBusy ? "active" : "idle" } } }),
      getThreadExecutionState: () => ({}),
      getConversation: () => ({}),
    });
    return ops.codex("mcp");
  };
  await assert.rejects(run(false), /protected/);
  await assert.rejects(run(true), /active or awaiting approval \(protected protected:active\)/);
  assert.equal(reloads, 0);
  protectedBusy = false;
  await assert.rejects(run(false), /protected/);
  assert.equal(reloads, 0);
  assert.equal((await run(true)).verified, "tool-call");
  assert.equal(reloads, 1);
});
test("Codex reload check waits for a validation chat that is still settling before reloading", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-reload-settle-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const adapterRoot = path.join(root, "adapter");
  fs.mkdirSync(adapterRoot);
  fs.writeFileSync(path.join(adapterRoot, "helper-binding.cjs"), "exports.loadedThreadIds=async()=>['dedicated']");
  fs.writeFileSync(path.join(adapterRoot, "execution-policy.cjs"), "module.exports={}");
  let reloads = 0, samples = 0;
  const connection = {
    sendAppServerRequest: async (name) => {
      if (name === "config/mcpServer/reload") { reloads++; return {}; }
      if (name === "mcpServerStatus/list") return { data: [{ name: "desktop-bridge", tools: { bridge_self: {} } }] };
      return { content: [{ text: JSON.stringify({ app: "codex", threadId: "dedicated", worker: { status: "current" } }) }] };
    },
  };
  const run = (idleSettleMs) => {
    const ops = operations({ app: "codex", root, adapterRoot, threadId: "dedicated", runId: "fixture",
      expiresAt: Date.now() + 60_000, idleSettleMs, idlePollMs: 1 }, createRequire(import.meta.url));
    ops.bound(connection, {
      readThread: async () => ({ thread: { status: { type: "idle" } } }),
      getThreadExecutionState: () => ({ inProgress: ++samples <= 3 }),
      getConversation: () => ({}),
    });
    return ops.codex("mcp");
  };
  await assert.rejects(run(0), /\(dedicated validation:inProgress\)/);
  assert.equal(reloads, 0);
  samples = 0;
  assert.equal((await run(5_000)).verified, "tool-call");
  assert.equal(samples, 4);
  assert.equal(reloads, 1);
});

test("Claude validation counts pending approvals and host dialogs from old and new builds as busy", () => {
  const { claudeBusy } = operations({ root: os.tmpdir(), app: "claude", runId: "busy-test", expiresAt: Date.now() + 10000 }, createRequire(import.meta.url));
  assert.equal(claudeBusy({}), false);
  assert.equal(claudeBusy({ pendingToolPermissions: [] }, {}), false);
  assert.equal(claudeBusy({ isRunning: true }), true);
  assert.equal(claudeBusy({ turnRunning: true }), true);
  assert.equal(claudeBusy({ pendingToolPermissions: [{ requestId: "r", toolName: "AskUserQuestion" }] }), true);
  assert.equal(claudeBusy({ pendingCwdTrustPrompt: {} }), true);
  assert.equal(claudeBusy({ pendingPermissionRequest: { id: "r" } }), true);
  assert.equal(claudeBusy({}, { pendingPermissionRequest: { id: "r" } }), true);
});
