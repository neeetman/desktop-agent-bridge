export function certifiedCapabilities(app, checks) {
  const result = ["read", "send"];
  const answers = app === "claude" && checks?.answer?.status === "passed" && checks.answer.evidence?.method === "respondToToolPermission" ? ["answer"] : [];
  for (const name of ["create", "permissions", "fullAccess", "mcp", "peerSend", "archive"]) {
    const row = checks?.[name];
    if (row?.status !== "passed") continue;
    const e = row.evidence;
    if (typeof e?.threadId !== "string" || !e.threadId)
      throw Error("Missing native chat ID for " + name);
    if (name === "create" && !e.cwd) throw Error("Missing creation workspace");
    if (name === "fullAccess" && (app !== "codex" || !result.includes("create") || !e.cwd || e.sandboxMode !== "danger-full-access" || e.approvalPolicy !== "never"))
      throw Error("Missing full-access creation readback");
    if (
      name === "permissions" &&
      (app !== "codex" ||
        !result.includes("create") ||
        e.threadId !== checks.create.evidence.threadId ||
        e.restored !== "read-only" ||
        e.changed !== "workspace-write")
    )
      throw Error("Missing permission restoration evidence");
    if (
      name === "mcp" &&
      (e.server !== "desktop-bridge" ||
        e.verified !== (app === "codex" ? "tool-call" : "connected"))
    )
      throw Error("Missing MCP reload readback");
    if (
      name === "peerSend" &&
      (app !== "claude" ||
        !result.includes("create") ||
        e.threadId !== checks.create.evidence.threadId ||
        !/^agent-bridge:[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._:@-]{1,200}$/.test(e.from ?? "") ||
        typeof e.name !== "string" || !e.name ||
        !["delivered", "queued"].includes(e.delivery) ||
        e.hostInjected !== true ||
        e.envelope !== true)
    )
      throw Error("Missing native peer card readback");
    if (
      name === "archive" &&
      (!result.includes("create") ||
        e.threadId !== checks.create.evidence.threadId ||
        e.archived !== true ||
        e.restored !== true ||
        typeof e.method !== "string" ||
        !e.method)
    )
      throw Error("Missing archive readback evidence");
    result.push(name);
  }
  return [...result, ...answers];
}
// What the bridge calls in each desktop. A new build that still has all of it can use the
// existing adapter: the version number itself decides nothing.
export const CLAUDE_READ_METHODS = ["getSessionList", "getSession", "getTranscriptTail", "getTranscriptPage", "getDetectedProjects"];
export const CLAUDE_WRITE_METHODS = ["sendMessage", "start", "setModel", "setEffort"];
// Optional: a build without them still sends.
export const CLAUDE_EXTRA_METHODS = ["mcpRetryConnection", "archive", "unarchive", "respondToToolPermission"];
// What answering a waiting Codex chat calls on its conversation manager.
export const CODEX_ANSWER_METHODS = ["getConversation", "replyWithUserInputResponse", "replyWithCommandExecutionApprovalDecision",
  "replyWithFileChangeApprovalDecision", "replyWithPermissionsRequestApprovalResponse"];
// What creating a managed chat and changing its permissions calls on the same manager. Names cannot
// show that a policy still takes effect, so on such a build every one is read back before any work
// is sent (verifyExecution).
export const CODEX_CREATE_METHODS = ["readThread", "getConversation", "getThreadExecutionState", "startConversation", "resumeConversation",
  "updateThreadSettingsForNextTurn", "setThreadTitle"];
export const CODEX_MANAGER_METHODS = [...new Set([...CODEX_ANSWER_METHODS, ...CODEX_CREATE_METHODS])];
// What the Codex MCP helper asks of the app server.
export const CODEX_MCP_REQUESTS = ["thread/loaded/list", "thread/read", "mcpServerStatus/list", "config/mcpServer/reload", "mcpServer/tool/call"];
// Raised when a check can grant something it could not before, so a build that passed the older
// one is checked once more. Evidence without a number is from rules 1.
export const INTERFACE_RULES = Object.freeze({ codex: 3, claude: 1 });
export const outdatedCheck = (profile) => profile?.evidence?.stage === "interface-verified" &&
  (profile.evidence.rules ?? 1) < INTERFACE_RULES[profile.app];
export function interfaceCapabilities(app, probe) {
  if (probe?.connected !== true) return [];
  if (app === "claude") {
    const has = (names) => names.every((name) => probe.methods?.includes(name));
    if (!has([...CLAUDE_READ_METHODS, ...CLAUDE_WRITE_METHODS])) return ["read"];
    return ["read", "send", ...(probe.sessionMap === true ? ["identity"] : []),
      ...(has(["mcpRetryConnection"]) ? ["mcp"] : []), ...(has(["archive", "unarchive"]) ? ["archive"] : []),
      ...(has(["respondToToolPermission"]) ? ["answer"] : [])];
  }
  // Codex publishes a schema for each tool: the arguments the bridge passes must exist,
  // and nothing it does not pass may be required.
  const accepts = (name, passed) => {
    const schema = probe.tools?.find((tool) => tool.name === name)?.inputSchema;
    return schema?.type === "object" && passed.every((key) => schema.properties?.[key]) &&
      (schema.required ?? []).every((key) => passed.includes(key));
  };
  if (!accepts("read_thread", ["threadId", "hostId", "turnLimit"]) || !accepts("send_message_to_thread", ["threadId", "hostId", "prompt"])) return ["read"];
  const manager = (names) => names.every((name) => probe.managerMethods?.includes(name));
  return ["read", "send",
    ...(manager(CODEX_CREATE_METHODS) ? ["create", "permissions", "fullAccess"] : []),
    ...(manager(CODEX_ANSWER_METHODS) ? ["answer"] : []),
    ...(probe.appServer?.mcpStatus === true && CODEX_MCP_REQUESTS.every((name) => probe.appServer.requests?.includes(name)) ? ["mcp"] : []),
    ...(accepts("set_thread_archived", ["source", "threadId", "hostId", "archived"]) ? ["archive"] : [])];
}
// The capability a profile needs for one use. Codex answers waiting chats through its execution
// helper; a build known by its interfaces alone may have that helper for reading and answering only.
export function requiredCapability(profile, capability) {
  if (profile.app !== "codex" || capability !== "execution") return capability;
  if (profile.coreApiVersion === 2) return "create";
  return profile.evidence?.stage !== "interface-verified" ? capability : profile.capabilities?.includes("create") ? "create" : "answer";
}
// Everything the execution helper does beyond that is checked against the capabilities.
export const limitedExecution = (profile) => profile?.coreApiVersion === 2 || profile?.evidence?.stage === "interface-verified";
export function generated(profile) {
  return ["messaging-verified", "capability-verified", "read-verified", "interface-verified"].includes(
    profile?.evidence?.stage,
  );
}
export function checkExecutionOperation(caps, method, input, allowFullAccess = false) {
  // Answering starts no work and sets no policy: the helper submits only what the owner was shown.
  if (["read", "waiting", "answer"].includes(method)) return;
  const permitted =
    method === "set_permissions"
      ? caps.includes("permissions")
      : ["create", "prepare"].includes(method) && caps.includes("create");
  // Full access is either certified for this build (fullAccess) or opted into
  // by the local operator on a permissions-certified build (allowFullAccess).
  const fullAccess = input?.sandboxMode === "danger-full-access" && input.approvalPolicy === "never" &&
    (caps.includes("fullAccess") || (allowFullAccess && caps.includes("permissions")));
  const restricted = input?.approvalPolicy === "on-request" && (
    input.sandboxMode === "read-only" ||
    (input.sandboxMode === "workspace-write" && caps.includes("permissions"))
  );
  if (
    !permitted ||
    !(fullAccess || restricted) ||
    input.writableRoots?.length
  )
    throw Object.assign(
      Error("Execution policy or operation outside the validated profile"),
      { code: "CAPABILITY_UNSUPPORTED", status: 503, dispatchNotStarted: true },
    );
}

const nativeExecution = (method, result) => method === "create" ? result.execution :
  method === "set_permissions" ? result.nativeExecution : result;
// On a build known by its interfaces alone, the policy Codex reports for the next turn must be the
// one that was asked for. A new chat starts empty, so nothing has run by then.
export function verifyExecution(method, input, result) {
  const native = nativeExecution(method, result), actual = native?.nextTurnPermissions;
  const plain = (dir) => String(dir).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  const allowed = [native?.cwd, ...(input?.writableRoots ?? [])].filter(Boolean).map(plain);
  if (!input?.sandboxMode || actual?.sandboxMode !== input.sandboxMode || actual.approvalPolicy !== input.approvalPolicy ||
      (actual.writableRoots ?? []).some((dir) => !allowed.includes(plain(dir))) ||
      (input.sandboxMode !== "danger-full-access" && native.nativeNextTurnSettings?.sandboxPolicy?.networkAccess === true))
    throw Object.assign(Error("Codex did not confirm the requested permissions; no work was sent"), {
      code: "EXECUTION_READBACK_MISMATCH", status: 503, createdThreadId: method === "create" ? result?.threadId : undefined,
    });
  return result;
}
export function verifyFullAccess(method, result) {
  const native = nativeExecution(method, result);
  const permissions = native?.nextTurnPermissions;
  if (permissions?.sandboxMode !== "danger-full-access" ||
      permissions.approvalPolicy !== "never" || permissions.writableRoots?.length) {
    throw Object.assign(Error("Native Codex did not confirm full access with approvals disabled"), {
      code: "EXECUTION_READBACK_MISMATCH",
      status: 503,
      createdThreadId: method === "create" ? result.threadId : undefined,
    });
  }
  return result;
}
export async function probeCapabilities(app, call, checkBuild, save, creationEvidence) {
  const checks = {};
  // Presence only: a real answer needs a request that waits for its person.
  if (app === "claude") {
    const probe = await call("probe").catch(() => null);
    if (probe?.methods?.includes("respondToToolPermission")) checks.answer = { status: "passed", evidence: { method: "respondToToolPermission" } };
  }
  if (creationEvidence) {
    checks.create = { status: "passed", evidence: creationEvidence };
    certifiedCapabilities(app, checks);
    save(checks);
  }
  for (const capability of ["create", "permissions", "fullAccess", "mcp", "peerSend", "archive"]) {
    if (capability === "create" && creationEvidence) continue;
    if (capability === "peerSend" && (app !== "claude" || checks.create.status !== "passed")) {
      checks.peerSend = app === "claude"
        ? { status: "skipped", reason: "No verified disposable chat" }
        : { status: "unsupported", reason: "Native peer message cards are a Claude feature" };
    } else if (
      (["permissions", "fullAccess"].includes(capability) &&
        (app === "claude" || checks.create.status !== "passed")) ||
      (capability === "archive" && checks.create.status !== "passed")
    ) {
      checks[capability] = {
        status: capability !== "archive" && app === "claude" ? "unsupported" : "skipped",
        reason:
          capability !== "archive" && app === "claude"
            ? "Bridge permission changes require a managed Codex chat"
            : "No verified disposable chat",
      };
    } else {
      await checkBuild();
      checks[capability] = { status: "attempting" };
      save(checks);
      try {
        checks[capability] = {
          status: "passed",
          evidence: await call(capability),
        };
        certifiedCapabilities(app, checks);
      } catch (e) {
        checks[capability] = {
          status: e.message.startsWith("DEFERRED:") ? "deferred" : "failed",
          reason: e.message,
        };
      }
    }
    save(checks);
  }
  return checks;
}
