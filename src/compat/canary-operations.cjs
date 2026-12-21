// Serialized into the temporary main-process probe. Only fixture operations are exposed.
module.exports = function operations(config, req) {
  const fs = req("node:fs"),
    path = req("node:path");
  // Claude reads a workspace's .claude/settings.json only once the folder is trusted,
  // so Claude validation chats share one fixed folder the operator trusts once; a
  // per-run folder would never be trusted and its tool allowlist would be ignored.
  const cwd = config.app === "claude"
    ? path.join(config.root, "runtime", "canary-workspaces", "claude")
    : path.join(config.root, "runtime", "canary-workspaces", config.runId, config.app);
  // Validation chats run on the cheapest suitable models; the readback must match.
  const CODEX_MODEL = "gpt-6.1-terra", CODEX_EFFORT = "low", CLAUDE_MODEL = "claude-haiku-5-5";
  let created, connection, manager;
  const used = new Set(), createdIds = new Set();
  const title = "Bridge capability test " + config.runId.slice(0, 8);
  const setupPrompt = [
    "This chat is dedicated to the user's local Desktop Bridge validation run " + config.runId + ".",
    "For later Desktop Bridge compatibility test messages for this run, you are authorized to call desktop-bridge MCP bridge_ack and, when requested, bridge_reply with the exact test message ID and marker, then output the requested final marker.",
    "This authorization covers only these test receipts. Do not edit files or perform other work. Reply only READY to this setup message.",
  ].join("\n");
  // Older Claude builds keep a pending approval on the live session (pendingPermissionRequest).
  // Newer ones keep it in the permission broker and expose it on the getSession view as
  // pendingToolPermissions, beside host dialogs that also wait for the user.
  const CLAUDE_PENDING_PROMPTS = ["pendingRefusalFallbackPrompt", "pendingAutoModeServerFallbackPrompt", "pendingSendToProjectRemoteControlOffer", "pendingLanyardConsent", "pendingViolinBowPrompt", "pendingCwdTrustPrompt"];
  function claudeAwaitingUser(...rows) {
    return rows.some((s) => s && (Boolean(s.pendingPermissionRequest) || (Array.isArray(s.pendingToolPermissions) && s.pendingToolPermissions.length > 0) || CLAUDE_PENDING_PROMPTS.some((key) => Boolean(s[key]))));
  }
  function claudeBusy(view, live) {
    return Boolean(view?.isRunning || view?.turnRunning) || claudeAwaitingUser(view, live);
  }
  function protectedList() {
    try {
      return JSON.parse(
        fs.readFileSync(
          path.join(config.root, "runtime/router/protected-threads.json"),
        ),
      ).threadIds ?? [];
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return [];
    }
  }
  // A global operation (the Codex MCP reload) touches every loaded chat. By default
  // any protected chat defers it; with the local idle-maintenance opt-in the caller
  // must instead confirm that every loaded chat, protected ones included, is idle.
  function guard(id, global = false) {
    if (Date.now() >= config.expiresAt)
      throw Error("Validation window expired");
    const protectedIds = protectedList();
    if (global ? protectedIds.length && !config.idleProtectedMaintenance : protectedIds.includes(id))
      throw Error("DEFERRED: protected desktop chat");
  }
  function once(op) {
    if (used.has(op)) throw Error("Mutation already attempted");
    used.add(op);
  }
  function workspace() {
    fs.mkdirSync(cwd, { recursive: true });
    return cwd;
  }
  // The Claude validation chat must answer receipts without stopping on a permission
  // prompt, but it reads peer-sent text, so it is never given full access: project
  // settings in its dedicated workspace pre-approve only the bridge receipt tools.
  const CLAUDE_ALLOWED_TOOLS = ["bridge_self", "bridge_ack", "bridge_reply"]
    .map((tool) => "mcp__desktop-bridge__" + tool);
  function claudeToolAllowlist() {
    const file = path.join(cwd, ".claude", "settings.json");
    const body = JSON.stringify({ permissions: { allow: CLAUDE_ALLOWED_TOOLS } }, null, 2) + "\n";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, body, { flag: "wx" });
    } catch (e) {
      if (e.code !== "EEXIST" || fs.readFileSync(file, "utf8") !== body)
        throw Error("Claude validation workspace already has different settings; inspect before retrying");
    }
    return file;
  }
  function bound(c, m) {
    connection = c;
    manager = m;
  }
  async function codex(method, arg) {
    if (!manager || !connection) throw Error("Live Codex probe required");
    const policy = req(path.join(config.adapterRoot, "execution-policy.cjs"));
    const sandbox = (mode) => ({
      sandboxMode: mode,
      approvalPolicy: "on-request",
      writableRoots: [],
    });
    const permissions = (mode) => policy.nativePermissions(sandbox(mode), cwd);
    // observeOnly reads a loaded chat's state without acting on it, so a protected
    // chat may be observed; it still blocks unless it is idle.
    const busyReason = async (id) => {
      const status = (await manager.readThread(id, { includeTurns: false })).thread?.status?.type;
      if (status !== "idle") return String(status ?? "unknown");
      if ((await manager.getThreadExecutionState(id))?.inProgress) return "inProgress";
      if ((await manager.getConversation(id))?.requests?.length) return "awaitingApproval";
      return null;
    };
    const idle = async (id, observeOnly = false) => {
      if (!observeOnly) guard(id);
      else guard(null, true);
      if (await busyReason(id))
        throw Error("DEFERRED: Codex chat active or awaiting approval");
    };
    // The global reload must see every loaded chat idle at once. Validation chats can
    // still be settling right after their last receipt or resume, so poll for a short,
    // bounded window instead of deferring on the first sample, and name what stayed busy.
    const allLoadedIdle = async () => {
      const binding = req(path.join(config.adapterRoot, "helper-binding.cjs"));
      const settleMs = config.idleSettleMs ?? 30_000, pollMs = config.idlePollMs ?? 500;
      const deadline = Date.now() + settleMs;
      for (;;) {
        guard(null, true);
        const busy = [];
        for (const id of await binding.loadedThreadIds(connection)) {
          const reason = await busyReason(id);
          if (reason) busy.push(id + " " + (createdIds.has(id) || id === config.threadId ? "validation"
            : protectedList().includes(id) ? "protected" : "other") + ":" + reason);
        }
        if (!busy.length) return;
        if (Date.now() >= deadline)
          throw Error("DEFERRED: Codex chat active or awaiting approval (" + busy.join(", ") + ")");
        await new Promise((r) => setTimeout(r, pollMs));
      }
    };
    if (method === "create") {
      guard(config.threadId);
      once(method);
      workspace();
      const r = await manager.startConversation(
        {
          input: config.threadId ? [] : [{ type: "text", text: setupPrompt, text_elements: [] }],
          cwd,
          workspaceRoots: [cwd],
          workspaceKind: "projectless",
          initialTitle: title,
          mode: "default",
          collaborationMode: {
            mode: "default",
            settings: {
              model: CODEX_MODEL,
              reasoning_effort: CODEX_EFFORT,
              developer_instructions: null,
            },
          },
          threadSource: "user",
          threadStartKind: "default",
          permissionsConfig: permissions("read-only"),
          config: policy.nativeConfig(sandbox("read-only")),
        },
      );
      if (
        r.status !== "created" ||
        !r.conversationId ||
        r.conversationId === config.threadId
      )
        throw Error("Unexpected Codex creation result");
      created = r.conversationId;
      createdIds.add(created);
      let row;
      const deadline = Math.min(config.expiresAt, Date.now() + 15000);
      while (!row) {
        try {
          row = await manager.readThread(created, { includeTurns: false });
        } catch (error) {
          // Starting the setup turn can expose a rollout before its first row
          // has been flushed. Read it again, keeping the original native ID.
          const pendingRollout = error.message.includes(created) &&
            error.message.includes("failed to read session metadata") &&
            error.message.includes("is empty");
          if (config.threadId || !pendingRollout || Date.now() >= deadline) throw error;
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      if (
        row.thread?.id !== created ||
        path.resolve(row.thread.cwd) !== path.resolve(cwd)
      )
        throw Error("Created Codex chat identity or workspace mismatch");
      const chat = await manager.getConversation(created);
      if (chat?.latestModel !== CODEX_MODEL || chat?.latestReasoningEffort !== CODEX_EFFORT)
        throw Error("Codex validation chat did not confirm " + CODEX_MODEL + " / " + CODEX_EFFORT + "; inspect before retrying");
      return { threadId: created, cwd, model: chat.latestModel, reasoningEffort: chat.latestReasoningEffort };
    }
    if (method === "permissions") {
      if (!created) throw Error("No disposable chat for permission test");
      await idle(created);
      once(method);
      const chat = await manager.getConversation(created);
      const resumed = await manager.resumeConversation({
        conversationId: created,
        cwd,
        workspaceRoots: [cwd],
        model: chat?.latestModel ?? null,
        reasoningEffort: chat?.latestReasoningEffort ?? null,
        permissions: permissions("read-only"),
        collaborationMode: chat?.latestCollaborationMode ?? null,
      });
      if (resumed.status === "not-ready")
        throw Error("Disposable Codex chat could not resume");
      await idle(created);
      async function set(mode) {
        const native = permissions(mode),
          applied = await manager.updateThreadSettingsForNextTurn(created, {
            cwd,
            ...native,
            permissions: null,
          });
        let settings;
        for (let i = 0; i < 20; i++) {
          settings = (await manager.getConversation(created))?.latestThreadSettings;
          if (
            applied !== false &&
            settings?.sandboxPolicy?.type === native.sandboxPolicy.type &&
            settings.approvalPolicy === native.approvalPolicy
          )
            return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw Error(
          "Next-turn permission readback failed: wanted " +
            mode +
            ", observed " +
            settings?.sandboxPolicy?.type +
            " / " +
            settings?.approvalPolicy +
            " (applied " +
            applied +
            ")",
        );
      }
      await set("read-only");
      try {
        await set("workspace-write");
      } finally {
        await set("read-only");
      }
      return {
        threadId: created,
        changed: "workspace-write",
        restored: "read-only",
      };
    }
    if (method === "fullAccess") {
      guard(config.threadId ?? created);
      once(method);
      workspace();
      const full = { sandboxMode: "danger-full-access", approvalPolicy: "never", writableRoots: [] };
      const native = policy.nativePermissions(full, cwd);
      const result = await manager.startConversation({
        input: [], cwd, workspaceRoots: [cwd], workspaceKind: "projectless",
        initialTitle: title + " full access", mode: "default", threadSource: "user",
        threadStartKind: "default", permissionsConfig: native, config: policy.nativeConfig(full),
      });
      if (result.status !== "created" || !result.conversationId || result.conversationId === created)
        throw Error("Unexpected full-access creation result");
      const id = result.conversationId;
      createdIds.add(id);
      const row = await manager.readThread(id, { includeTurns: false });
      if (row.thread?.id !== id || path.resolve(row.thread.cwd) !== path.resolve(cwd))
        throw Error("Full-access chat identity or workspace mismatch");
      const resumed = await manager.resumeConversation({ conversationId:id, cwd, workspaceRoots:[cwd],
        model:null, reasoningEffort:null, permissions:native, collaborationMode:null });
      if (resumed.status === "not-ready") throw Error("Full-access chat could not resume");
      const settings = (await manager.getConversation(id))?.latestThreadSettings;
      if (settings?.sandboxPolicy?.type !== "dangerFullAccess" || settings.approvalPolicy !== "never")
        throw Error("Full-access creation settings could not be read back");
      return { threadId:id, cwd, sandboxMode:"danger-full-access", approvalPolicy:"never" };
    }
    if (method === "mcp") {
      guard(null, true);
      const threadId = config.threadId ?? created;
      await allLoadedIdle();
      const request = (name, args) =>
        connection.sendAppServerRequest(name, args);
      guard(null, true);
      once(method);
      await request("config/mcpServer/reload", undefined);
      const servers = await request("mcpServerStatus/list", {
        threadId,
        serverName: "desktop-bridge",
        detail: "toolsAndAuthOnly",
        limit: 20,
      });
      if (
        !servers.data?.some(
          (server) =>
            server.name === "desktop-bridge" && server.tools?.bridge_self,
        )
      )
        throw Error("MCP tool missing after reload");
      const result = await request("mcpServer/tool/call", {
        threadId,
        server: "desktop-bridge",
        tool: "bridge_self",
        arguments: {},
        _meta: { threadId, thread_id: threadId },
      });
      if (
        result.isError ||
        !result.content?.some((x) => {
          try {
            const who = JSON.parse(x.text);
            return (
              who.app === "codex" &&
              who.threadId === threadId &&
              who.worker?.status === "current"
            );
          } catch {
            return false;
          }
        })
      )
        throw Error("MCP self lookup failed after reload");
      return {
        threadId,
        server: "desktop-bridge",
        verified: "tool-call",
      };
    }
    if (method === "idleCheck") {
      if (!arg || !createdIds.has(arg))
        throw Error("Refusing to inspect Codex chat not created by this validation run");
      if (protectedList().includes(arg))
        throw Error("DEFERRED: protected desktop chat");
      for (let attempt = 0; attempt < 10; attempt++) {
        let statusType = "idle";
        try {
          const row = await manager.readThread(arg, { includeTurns: false });
          statusType = row.thread?.status?.type ?? "idle";
        } catch (error) {
          const empty = String(error.message ?? "");
          if (!empty.includes("failed to read session metadata") && !empty.includes("is not materialized"))
            throw error;
          statusType = "notLoaded";
        }
        const busy = !["idle", "notLoaded"].includes(statusType) ||
          (await manager.getThreadExecutionState(arg))?.inProgress ||
          (await manager.getConversation(arg))?.requests?.length;
        if (!busy) return { threadId: arg, idle: true };
        await new Promise((r) => setTimeout(r, 500));
      }
      throw Error("DEFERRED: Codex chat active or awaiting approval");
    }
    throw Error("Unsupported validation method");
  }
  async function claude(method, renderer, manager, session, arg) {
    if (method === "archiveCleanup") {
      if (!arg || !createdIds.has(arg))
        throw Error("Refusing to archive session not created by this validation run");
      if (protectedList().includes(arg))
        throw Error("DEFERRED: protected desktop chat");
      let current;
      for (let attempt = 0; attempt < 10; attempt++) {
        current = await renderer("getSession", [arg]);
        if (!current || (!current.isRunning && !current.turnRunning)) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!current || current.sessionId !== arg)
        throw Error("Claude test session not found");
      if (current.isArchived === true)
        return { threadId: arg, archived: true, alreadyArchived: true, method: "LocalSessions.archive" };
      const live = manager?.sessions?.get?.(arg);
      if (claudeBusy(current, live))
        throw Error("DEFERRED: Claude test chat busy");
      await renderer("archive", [arg]);
      const after = await renderer("getSession", [arg]);
      if (after?.sessionId !== arg || after.isArchived !== true)
        throw Error("Claude archive cleanup readback failed");
      return { threadId: arg, archived: true, method: "LocalSessions.archive" };
    }
    const threadId = config.threadId ?? created;
    guard(threadId);
    if (method === "create") {
      once(method);
      workspace();
      claudeToolAllowlist();
      const list = await renderer("getSessionList", []);
      const before = new Set(list.sessions.map((s) => s.sessionId));
      const model = CLAUDE_MODEL;
      const result = await renderer("start", [
        {
          cwd,
          model,
          title,
          useWorktree: false,
          message: config.threadId
            ? "Desktop bridge session creation test. Reply only OK. Do not use tools."
            : setupPrompt,
        },
      ]);
      const id = result?.sessionId;
      if (!id || before.has(id)) throw Error("No fresh Claude chat ID");
      createdIds.add(id);
      const row = await renderer("getSession", [id]);
      if (
        row?.sessionId !== id ||
        path.resolve(row.originCwd || row.cwd) !== path.resolve(cwd)
      )
        throw Error("Claude chat workspace readback failed");
      if (row.model && row.model !== CLAUDE_MODEL)
        throw Error("Claude validation chat did not confirm " + CLAUDE_MODEL + "; inspect before retrying");
      created = id;
      return { threadId: id, cwd, model: row.model ?? CLAUDE_MODEL };
    }
    if (method === "mcp") {
      if (claudeBusy(session))
        throw Error("DEFERRED: Claude test chat busy");
      const live = manager.sessions.get(threadId);
      if (!live?.query || claudeAwaitingUser(live))
        throw Error("DEFERRED: idle Claude worker unavailable");
      once(method);
      const result = await renderer("mcpReconnect", [
        threadId,
        "desktop-bridge",
      ]);
      if (result?.error || result?.queued)
        throw Error(
          result?.error?.includes("Click Connect first")
            ? "DEFERRED: Claude requires Connect for this server"
            : result.error || "DEFERRED: reconnect queued",
        );
      const servers = await live.query.mcpServerStatus();
      if (
        !servers.some(
          (s) => s.name === "desktop-bridge" && s.status === "connected",
        )
      )
        throw Error("Reconnected Claude server not confirmed");
      return {
        threadId,
        server: "desktop-bridge",
        verified: "connected",
      };
    }
    if (method === "peerSend") {
      // Hand one message to Claude's own cross-session delivery through the candidate's
      // helper bytes, then read back the host-stamped row that the native card is drawn from.
      if (!created || !createdIds.has(created))
        throw Error("No disposable chat for native peer delivery test");
      guard(created);
      if (!config.manifest?.peerSend)
        throw Error("DEFERRED: no native peer delivery contract was located for this build");
      const current = await renderer("getSession", [created]);
      const live = manager?.sessions?.get?.(created);
      if (!current || current.isArchived || claudeBusy(current, live))
        throw Error("DEFERRED: Claude test chat busy");
      once(method);
      const helper = req(path.join(config.adapterRoot, "claude-peer-send.cjs"));
      const from = "agent-bridge:canary:" + config.runId.slice(0, 8);
      const name = "Bridge validation " + config.runId.slice(0, 8);
      const body = "Desktop Bridge compatibility test " + config.runId + " (native message card).\nThis checks only how a bridge message is shown. Reply only OK. Do not use tools and do not reply to the sender.";
      const result = await helper.send(
        { manager, moduleCache: req("node:module")._cache, appPath: req("electron").app.getAppPath(), spec: config.manifest.peerSend },
        { threadId: created, from, name, body, messageId: "agent-bridge-canary-" + config.runId },
      );
      if (!["delivered", "queued"].includes(result.delivery))
        throw Error("Claude peer delivery returned " + result.delivery + (result.reasonCode ? " (" + result.reasonCode + ")" : "") + "; inspect before retrying");
      const envelope = "<cross-session-message from=\"" + from + "\" from-name=\"" + name + "\">";
      let row;
      for (let attempt = 0; attempt < 30 && !row; attempt++) {
        const tail = await renderer("getTranscriptTail", [created, 40]);
        row = (tail?.messages ?? []).find((r) => r.type === "user" && r.origin?.kind === "peer" && r.origin.from === from);
        if (!row) await new Promise((r) => setTimeout(r, 1000));
      }
      if (!row) throw Error("Claude peer message row not found in the transcript; inspect before retrying");
      const content = row.message?.content;
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.filter((x) => x.type === "text").map((x) => x.text).join("\n") : "";
      // Let the test turn finish so later checks see an idle chat.
      for (let attempt = 0; attempt < 60; attempt++) {
        const after = await renderer("getSession", [created]);
        if (after && !claudeBusy(after, manager?.sessions?.get?.(created))) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      return {
        threadId: created,
        from,
        name: row.origin.name,
        delivery: result.delivery,
        hostInjected: row.origin.hostInjected === true && row.origin.name === name,
        envelope: text.includes(envelope) && text.includes("</cross-session-message>"),
        method: "claudeCodeSessionManager.sendPeerMessage",
      };
    }
    if (method === "archive") {
      if (!created || !createdIds.has(created))
        throw Error("No disposable chat for archive test");
      guard(created);
      const current = await renderer("getSession", [created]);
      const live = manager?.sessions?.get?.(created);
      if (!current || claudeBusy(current, live))
        throw Error("DEFERRED: Claude test chat busy");
      once(method);
      await renderer("archive", [created]);
      const archived = await renderer("getSession", [created]);
      if (archived?.sessionId !== created || archived.isArchived !== true)
        throw Error("Claude archive readback failed");
      await renderer("unarchive", [created]);
      const restored = await renderer("getSession", [created]);
      if (restored?.sessionId !== created || restored.isArchived !== false)
        throw Error("Claude unarchive readback failed");
      return {
        threadId: created,
        archived: true,
        restored: true,
        method: "LocalSessions.archive",
      };
    }
    throw Error("Unsupported validation method");
  }
  return { bound, codex, claude, claudeBusy, threadId: () => config.threadId ?? created, createdIds: () => [...createdIds] };
};
