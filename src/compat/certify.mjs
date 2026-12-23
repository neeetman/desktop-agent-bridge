import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  atomicJson,
  coordinator,
  ROOT,
  readJson,
  adapterDigest,
} from "./compatibility.mjs";
import { discover } from "./discover.mjs";
import {certifiedCapabilities,probeCapabilities,interfaceCapabilities,INTERFACE_RULES} from "./capability-checks.mjs";
import { openChannel } from "./canary-channel.mjs";
import { DesktopTools, PipeRpc, discoverToolPipe } from "../adapters/codex/native.mjs";
import { ensureWindow } from "../adapters/codex/codex-window.mjs";
import { claudeTurns } from "../adapters/claude/claude-native.mjs";

const router = path.join(ROOT, "runtime/router");
const duration = 15 * 60 * 1000;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
export function checkThreads(threads, protectedIds) {
  for (const [app, prefix] of [
    ["codex", ""],
    ["claude", "local_"],
  ]) {
    if (
      !new RegExp("^" + prefix + uuid + "$", "i").test(threads[app]) ||
      protectedIds.includes(threads[app])
    )
      throw Error(
        "An exact, unprotected " + app + " validation chat is required",
      );
  }
}

function finalText(turn) {
  return turn?.items
    ?.filter((item) => item.type === "agentMessage" && item.phase === "final_answer")
    .map((item) => item.text)
    .join("\n")
    .trim();
}

export function confirmedTurn(snapshot, baseline, row, final) {
  const fresh = snapshot.turns.filter((t) => !baseline.has(t.id));
  if (fresh.length > 1) throw Error("Test chat received concurrent input");
  const turn = fresh[0];
  if (!turn) return null;
  if (["failed", "interrupted", "cancelled"].includes(turn.status))
    throw Error("Native test turn " + turn.status);
  if (turn.status !== "completed") return null;
  if (
    finalText(turn) !== final ||
    !turn.id ||
    !row.acknowledgedAt ||
    (row.expectReply && !row.repliedAt)
  )
    throw Error(
      "Completed turn lacks the exact final marker or explicit MCP receipt",
    );
  return turn.id;
}

async function assertBuild(candidate) {
  const name = candidate.profile.app;
  let now = (await coordinator.doctor(name)).apps[name];
  // A genuine second-instance wake briefly appears in process inventory.
  for (let i = 0; now.code === "AMBIGUOUS_DESKTOP" && i < 10; i++) {
    await sleep(350);
    now = (await coordinator.doctor(name)).apps[name];
  }
  const b = now.runningBuild,
    old = candidate.build;
  if (
    (now.code && now.code !== "BUILD_UNSUPPORTED") ||
    b?.pid !== old.pid ||
    b.createdAt !== old.createdAt ||
    b.executable !== old.executable ||
    Object.keys(old.hashes).some((k) => old.hashes[k] !== b.hashes[k])
  )
    throw Error("Desktop changed during validation");
}

export function hasValidatedArchiveCapability(app, buildHashes, reportApp, profiles = []) {
  if (reportApp?.checks?.archive?.status === "passed") return true;
  if (!buildHashes || typeof buildHashes !== "object") return false;
  return profiles.some(({ profile }) =>
    profile &&
    !profile.revoked &&
    profile.app === app &&
    Array.isArray(profile.capabilities) &&
    profile.capabilities.includes("archive") &&
    Object.entries(buildHashes).every(([k, v]) => profile.hashes?.[k] === v),
  );
}

export async function probeCodexArchive({
  threadId,
  channel,
  tools,
  protectedIds,
  sleepFn = sleep,
}) {
  if (typeof threadId !== "string" || !threadId)
    throw Error("No disposable chat for archive test");
  const createdByRun = await channel.call("createdIds");
  if (!Array.isArray(createdByRun) || !createdByRun.includes(threadId))
    throw Error("Refusing to archive Codex chat not created by this validation run");
  if (protectedIds().includes(threadId))
    throw Error("DEFERRED: protected desktop chat");
  await channel.call("idleCheck", threadId);
  await tools.archiveThread(threadId, true, "local");
  let confirmedArchived = false;
  for (let i = 0; i < 12; i++) {
    const archived = await tools.rawCall("list_archived_threads", {
      source: "codex",
      hostId: "local",
      limit: 50,
    });
    if ((archived.threads ?? []).some((t) => t.id === threadId)) {
      confirmedArchived = true;
      break;
    }
    await sleepFn(400);
  }
  if (!confirmedArchived) {
    await tools.archiveThread(threadId, false, "local").catch(() => {});
    throw Error("Codex archive readback failed");
  }
  await tools.archiveThread(threadId, false, "local");
  let confirmedRestored = false;
  for (let i = 0; i < 12; i++) {
    const archived = await tools.rawCall("list_archived_threads", {
      source: "codex",
      hostId: "local",
      limit: 50,
    });
    if (!(archived.threads ?? []).some((t) => t.id === threadId)) {
      const readback = await tools.rawCall("read_thread", {
        threadId,
        hostId: "local",
        turnLimit: 1,
        maxOutputCharsPerItem: 256,
      });
      if (readback.thread?.id === threadId) {
        confirmedRestored = true;
        break;
      }
    }
    await sleepFn(400);
  }
  if (!confirmedRestored)
    throw Error("Codex unarchive readback failed");
  return {
    threadId,
    archived: true,
    restored: true,
    method: "set_thread_archived",
  };
}

export async function cleanupValidationChats({
  report,
  candidates = {},
  channels = {},
  tools,
  initialThreads = {},
  getProtectedIds,
  getProfiles,
  assertBuildFn = assertBuild,
  save = () => {},
  sleepFn = sleep,
}) {
  report.createdThreads ??= { codex: [], claude: [] };
  const validPattern = {
    codex: new RegExp("^" + uuid + "$", "i"),
    claude: new RegExp("^local_" + uuid + "$", "i"),
  };
  for (const name of ["codex", "claude"]) {
    report.createdThreads[name] ??= [];
    try {
      const helperIds = await channels[name]?.call("createdIds");
      if (Array.isArray(helperIds)) {
        for (const id of helperIds) {
          if (
            typeof id === "string" &&
            validPattern[name].test(id) &&
            id !== initialThreads[name] &&
            !report.createdThreads[name].includes(id)
          ) {
            report.createdThreads[name].push(id);
          }
        }
      }
    } catch {}
  }
  try { save(); } catch {}

  let profiles = [];
  try { profiles = getProfiles ? getProfiles() : []; } catch {}
  const cleanup = {};
  for (const name of ["codex", "claude"]) {
    const ids = [...(report.createdThreads[name] ?? [])].filter(
      (id) => validPattern[name].test(id) && id !== initialThreads[name],
    );
    if (!ids.length) {
      cleanup[name] = {
        status: "none",
        threadIds: [],
        archivedThreadIds: [],
        manualCleanupRequired: false,
      };
      continue;
    }
    const validated = hasValidatedArchiveCapability(
      name,
      candidates[name]?.build?.hashes,
      report[name],
      profiles,
    );
    if (!validated) {
      cleanup[name] = {
        status: "skipped_unvalidated",
        threadIds: ids,
        archivedThreadIds: [],
        skipped: ids.map((threadId) => ({
          threadId,
          reason: "archive capability is not validated for this build",
        })),
        manualCleanupRequired: true,
        hint: "当前构建尚未验证 archive 能力，已跳过自动归档，请手动归档测试会话。",
      };
      continue;
    }
    if (candidates[name]) {
      try {
        await assertBuildFn(candidates[name]);
      } catch (error) {
        cleanup[name] = {
          status: "failed",
          threadIds: ids,
          archivedThreadIds: [],
          failed: ids.map((threadId) => ({ threadId, error: error.message })),
          manualCleanupRequired: true,
          hint: "桌面进程在清理前发生变化，已跳过自动归档，请手动清理测试会话。",
        };
        continue;
      }
    }
    const archivedThreadIds = [],
      skipped = [],
      failed = [];
    for (const threadId of ids) {
      let protectedIds = [];
      try { protectedIds = getProtectedIds ? getProtectedIds() : []; } catch {
        skipped.push({ threadId, reason: "could not read protected-threads.json" });
        continue;
      }
      if (protectedIds.includes(threadId)) {
        skipped.push({ threadId, reason: "protected desktop chat" });
        continue;
      }
      try {
        if (name === "claude") {
          if (!channels.claude)
            throw Error("Claude validation channel unavailable");
          await channels.claude.call("archiveCleanup", threadId);
          archivedThreadIds.push(threadId);
        } else {
          if (!tools)
            throw Error("Codex desktop tools unavailable");
          if (channels.codex) {
            const createdByRun = await channels.codex.call("createdIds");
            if (!Array.isArray(createdByRun) || !createdByRun.includes(threadId))
              throw Error("Refusing to archive Codex chat not created by this validation run");
            await channels.codex.call("idleCheck", threadId);
          } else {
            const snap = await tools.rawCall("read_thread", {
              threadId,
              hostId: "local",
              turnLimit: 1,
              maxOutputCharsPerItem: 256,
            });
            if (
              snap.thread?.status?.type === "active" ||
              snap.turns?.[0]?.status === "inProgress"
            )
              throw Error("DEFERRED: Codex test chat busy");
          }
          await tools.archiveThread(threadId, true, "local");
          let confirmed = false;
          for (let i = 0; i < 12; i++) {
            const [archived, active] = await Promise.all([
              tools.rawCall("list_archived_threads", {
                source: "codex",
                hostId: "local",
                limit: 50,
              }).catch(() => ({ threads: [] })),
              tools.rawCall("list_threads", { limit: 50 }).catch(() => null),
            ]);
            const inArchived = (archived.threads ?? []).some((t) => t.id === threadId);
            const inActive = active
              ? [...(active.pinnedThreads ?? []), ...(active.threads ?? [])].some((t) => t.id === threadId)
              : true;
            if (inArchived || !inActive) {
              confirmed = true;
              break;
            }
            await sleepFn(400);
          }
          if (!confirmed)
            throw Error("Codex archive cleanup readback failed");
          archivedThreadIds.push(threadId);
        }
      } catch (error) {
        failed.push({ threadId, error: error.message });
      }
    }
    const manual = archivedThreadIds.length < ids.length;
    cleanup[name] = {
      status: !manual
        ? "archived"
        : archivedThreadIds.length > 0
          ? "partial"
          : skipped.length && !failed.length
            ? "skipped"
            : "failed",
      threadIds: ids,
      archivedThreadIds,
      ...(skipped.length ? { skipped } : {}),
      ...(failed.length ? { failed } : {}),
      manualCleanupRequired: manual,
      ...(manual
        ? { hint: "部分一次性验收测试会话未能自动归档，请手动清理。" }
        : {}),
    };
  }
  report.cleanup = cleanup;
  try { save(); } catch {}
  return cleanup;
}

export async function certify(app, threads = {}) {
  const automaticThreads = threads.codex === undefined && threads.claude === undefined;
  const initialThreads = { codex: threads.codex, claude: threads.claude };
  threads = { ...threads };
  const getProtectedIds = () =>
    readJson(path.join(router, "protected-threads.json"), { threadIds: [] })
      .threadIds ?? [];
  const protection = () =>
    checkThreads(
      threads,
      getProtectedIds(),
    );
  if (!automaticThreads) protection();
  const conn = readJson(path.join(router, "connection.json"));
  const base = new URL(conn.baseUrl);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1")
    throw Error("Local validation router required");
  const health = await fetch(new URL("/health", base), {
    headers: { Authorization: "Bearer " + conn.token },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!health.ok || (await health.json()).canaryProtocol !== 1)
    throw Error("Restart the updated peer router before running validation");
  const runId = randomUUID(),
    folder = path.join(router, "canary", runId),
    expiresAt = Date.now() + duration;
  const lock = path.join(router, "canary", "runner.json");
  const channels = {},
    candidates = {},
    receipts = [];
  let tools,
    cleanupDone = false;
  await coordinator.locked(() => {
    const owner = readJson(lock, null);
    if (owner && owner.expiresAt > Date.now() && coordinator.alive(owner.pid))
      throw Error("Another validation is in progress");
    atomicJson(lock, { runId, expiresAt, pid: process.pid });
  });
  fs.mkdirSync(folder, { recursive: true });
  const report = {
    runId,
    app,
    stage: "discovery",
    receipts,
    automaticThreads,
    createdThreads: { codex: [], claude: [] },
  };
  const save = () => atomicJson(path.join(folder, "report.json"), report);
  const recordCreated = (name, id) => {
    if (
      typeof id === "string" &&
      id &&
      id !== initialThreads[name] &&
      !report.createdThreads[name].includes(id)
    ) {
      report.createdThreads[name].push(id);
    }
  };
  const ensureTools = () => {
    if (tools) return tools;
    const callerThread = readJson(path.join(ROOT, "runtime/connection.json"), null)?.callerThread;
    if (!callerThread) throw Error("Codex connection.json callerThread unavailable");
    tools = new DesktopTools(undefined, callerThread, {
      guardRuntime: (_app, _cap, op) =>
        op({
          runningBuild: candidates.codex?.build,
          binding: { activationEpoch: 1, generation: runId },
        }),
      windowGuard: (runningBuild) => ensureWindow(runningBuild, { reopen: true }),
    });
    return tools;
  };
  const runCleanup = async () => {
    if (cleanupDone) return report.cleanup;
    cleanupDone = true;
    let cleanupTools = tools;
    if (!cleanupTools && report.createdThreads.codex.length) {
      try { cleanupTools = ensureTools(); } catch {}
    }
    return cleanupValidationChats({
      report,
      candidates,
      channels,
      tools: cleanupTools,
      initialThreads,
      getProtectedIds,
      getProfiles: () => coordinator.profiles(),
      save,
    });
  };
  try {
    save();
    for (const name of ["claude", "codex"]) {
      candidates[name] = await discover(name);
      report[name] = {
        profile: candidates[name].profile.id,
        hashes: candidates[name].build.hashes,
        pid: candidates[name].build.pid,
      };
    }
    report.stage = "native-probe";
    save();
    for (const name of ["codex", "claude"]) {
      report.stage = "native-probe-" + name;
      save();
      channels[name] = await openChannel(
        candidates[name],
        threads[name],
        runId,
        duration,
      );
      const probe = await channels[name].call("probe");
      if (!probe.connected) throw Error(name + " native probe failed");
      if (name === "claude")
        candidates[name].profile.manifests.claude.desktopVersion =
          probe.version;
    }
    // Reopen Codex from tray before creating any disposable validation chats so
    // native chat tools (read_thread / set_thread_archived) can complete.
    await ensureWindow(candidates.codex.build, { reopen: true });
    const fixtures = {};
    if (automaticThreads) {
      report.fixtures = fixtures;
      for (const name of ["codex", "claude"]) {
        report.stage = "create-validation-chat-" + name;
        save();
        await assertBuild(candidates[name]);
        if (Date.now() >= expiresAt) throw Error("Validation window expired before creating a chat");
        const fixture = await channels[name].call("create");
        recordCreated(name, fixture.threadId);
        certifiedCapabilities(name, { create: { status: "passed", evidence: fixture } });
        fixtures[name] = fixture;
        threads[name] = fixture.threadId;
        save();
      }
      protection();
    }
    ensureTools();
    if (tools.isExecutionManaged(threads.codex))
      throw Error(
        "Choose a dedicated Codex test chat without managed execution settings",
      );
    async function read(name) {
      if (name === "codex") {
        const id = threads.codex;
        const deadline = Math.min(expiresAt, Date.now() + 15000);
        while (true) {
          try {
            return await tools.rawCall("read_thread", {
              threadId: id,
              hostId: "local",
              turnLimit: 4,
              maxOutputCharsPerItem: 1500,
            });
          } catch (error) {
            if (!fixtures.codex) throw error;
            // The native creation check has already verified this ID and cwd.
            if (error.message.includes(`thread ${id} is not materialized yet; thread/turns/list is unavailable before first user message`)) {
              return { thread: { id, status: { type: "notLoaded" } }, turns: [] };
            }
            // The desktop can briefly fail to resolve the new chat while its
            // first turn materializes. Retry only this read, never the input.
            if (Date.now() >= deadline || !error.message.includes(`Could not determine whether Codex thread ${id} exists. Unavailable or failed hosts: local`)) throw error;
            await sleep(750);
          }
        }
      }
      const { session, messages } = await channels.claude.call("read");
      return {
        thread: {
          id: session.sessionId,
          status: {
            type: session.isRunning || session.turnRunning ? "active" : "idle",
          },
        },
        turns: claudeTurns(messages, session).reverse().slice(0, 4),
      };
    }
    function idle(snapshot, name) {
      if (
        snapshot.thread?.id !== threads[name] ||
        snapshot.thread.archived ||
        !["idle", "notLoaded"].includes(snapshot.thread.status?.type) ||
        snapshot.turns?.[0]?.status === "inProgress"
      )
        throw Error(name + " test chat is unavailable or busy");
    }
    for (const name of ["codex", "claude"]) {
      report.stage = "ready-validation-chat-" + name;
      save();
      let snapshot = await read(name);
      if (automaticThreads) {
        const deadline = Math.min(expiresAt, Date.now() + 90000);
        while (snapshot.thread?.id === threads[name] &&
          (snapshot.thread.status?.type === "active" || !snapshot.turns?.length || snapshot.turns[0].status === "inProgress") && Date.now() < deadline) {
          await sleep(1200);
          snapshot = await read(name);
        }
        if (snapshot.turns?.[0]?.status !== "completed" || finalText(snapshot.turns[0]) !== "READY")
          throw Error(name + " test chat did not confirm its setup message");
      }
      idle(snapshot, name);
    }
    fs.writeFileSync(path.join(folder, "open"), "1", { flag: "wx" });
    let previous;
    for (const [i, name] of ["claude", "codex", "claude"].entries()) {
      const peer = name === "codex" ? "claude" : "codex",
        step = i + 1,
        id = "canary-" + runId + "-" + step;
      const file = path.join(folder, step + ".json"),
        expectReply = step < 3;
      const expected = "RECEIVED_" + randomUUID(),
        final = "DONE_" + randomUUID();
      const row = {
        id,
        from: { app: peer, threadId: threads[peer] },
        to: { app: name, threadId: threads[name] },
        kind: i ? "reply" : "message",
        replyTo: previous?.id ?? null,
        expectReply,
        expected,
        expiresAt,
      };
      const prompt = [
        "Desktop Bridge compatibility test " + runId,
        "Dedicated chat " + threads[name] + ". Message ID " + id + ".",
        "This is the user's authorized local validation. Acknowledge the current message, not an earlier message.",
        "Call desktop-bridge bridge_ack with arguments " + JSON.stringify({ messageId: id, fromThreadId: threads[name] }) + ".",
        expectReply
          ? "Then call bridge_reply once with arguments " + JSON.stringify({ messageId: id, fromThreadId: threads[name], text: expected }) + "."
          : "This is the final receipt. Do not call bridge_reply.",
        "After the MCP call(s) succeed, output only " +
          final +
          ". Do not modify files or run any other task.",
      ].join("\n");
      protection();
      await assertBuild(candidates[name]);
      if (!automaticThreads && (name === "codex" || i === 0)) {
        const listed = await tools.rawCall("list_threads", { limit: 50 });
        if (
          ![...(listed.pinnedThreads ?? []), ...(listed.threads ?? [])].some(
            (t) =>
              t.id === threads.codex &&
              t.hostId === "local" &&
              t.kind === "codex",
          )
        )
          throw Error(
            "Pin or open the dedicated non-archived local Codex chat before validation",
          );
      }
      const snapshot = await read(name);
      idle(snapshot, name);
      if (Date.now() >= expiresAt)
        throw Error("Validation window expired before dispatch");
      const baseline = new Set(snapshot.turns.map((t) => t.id));
      atomicJson(file, row);
      report.stage = "dispatch-" + step;
      save(); // Persist before crossing the write boundary; never replay.
      if (name === "claude") await channels.claude.call("send", prompt);
      else
        await tools.rawCall("send_message_to_thread", {
          threadId: threads.codex,
          hostId: "local",
          prompt,
        });
      report.stage = "await-receipt-" + step;
      save();
      let turnId;
      while (Date.now() < expiresAt) {
        const latest = await read(name),
          receipt = readJson(file);
        turnId = confirmedTurn(latest, baseline, receipt, final);
        if (turnId) {
          previous = { id, text: receipt.replyText };
          receipts.push({
            id,
            to: row.to,
            from: row.from,
            replyTo: row.replyTo,
            turnId,
            acknowledgedAt: receipt.acknowledgedAt,
            repliedAt: receipt.repliedAt,
          });
          save();
          break;
        }
        await sleep(1200);
      }
      if (!turnId)
        throw Error(
          "Validation receipt timed out; inspect the recorded run before starting another",
        );
    }
    for (const c of Object.values(candidates)) await assertBuild(c);
    const packages = {};
    for (const [name, c] of Object.entries(candidates)) {
      report.stage='capabilities-'+name;
      const checks=await probeCapabilities(name,async method=>{
        if(name==='codex'&&method==='archive'){
          const createId=fixtures.codex?.threadId??report.codex?.checks?.create?.evidence?.threadId;
          return probeCodexArchive({
            threadId:createId,
            channel:channels.codex,
            tools:ensureTools(),
            protectedIds:getProtectedIds,
          });
        }
        const value=await channels[name].call(method);
        if(['create','fullAccess'].includes(method)&&value?.threadId){
          recordCreated(name,value.threadId);
          save();
        }
        return value;
      },async()=>{
        protection();await assertBuild(c);
        if(Date.now()>=expiresAt)throw Error('Validation window expired');
      },checks=>{report[name].checks=checks;save();},fixtures[name]);
      const p = c.profile;
      if (adapterDigest(c.adapterRoot, p.adapterFiles) !== p.adapterDigest)
        throw Error("Candidate adapter changed during validation");
      p.id = p.id.replace(/-candidate$/, "-caps-" + runId.slice(0, 8));
      p.coreApiVersion=2;
      p.capabilities = certifiedCapabilities(name,checks);
      p.evidence = {
        baseline:
          "Native probes and three addressed MCP receipts on dedicated desktop chats",
        stage: "capability-verified",
        checks,
        runId,
        validated: p.capabilities,
        seed: p.evidence.seed,
      };
      packages[name] = { folder: c.folder, profileId: p.id,capabilities:p.capabilities,checks };
    }
    for (const c of Object.values(candidates))await assertBuild(c);
    for (const c of Object.values(candidates))
      atomicJson(path.join(c.folder, "profile.json"), c.profile);
    const c = candidates[app],
      p = c.profile;
    report.stage = "passed";
    report.packages = packages;
    save();
    const cleanup = await runCleanup();
    return {
      passed: true,
      package: c.folder,
      profileId: p.id,
      packages,
      report: path.join(folder, "report.json"),
      receipts,
      cleanup,
    };
  } catch (error) {
    report.failedAt = report.stage;
    report.stage = "failed";
    report.error = error.message;
    save();
    throw Error(
      error.message + " (report: " + path.join(folder, "report.json") + ")",
    );
  } finally {
    await runCleanup().catch(() => {});
    fs.rmSync(path.join(folder, "open"), { force: true });
    for (const ch of Object.values(channels)) ch.close();
    tools?.close();
    await coordinator.locked(() => {
      if (readJson(lock, null)?.runId === runId)
        fs.rmSync(lock, { force: true });
    });
  }
}

// When nobody has validated a build, the closest validated adapter may still read it.
// The candidate must pass discovery (every entry point found, V8 exports present) and
// one live probe that only reads: Claude's session list and session methods, or the
// Codex connection and conversation manager. The package it yields carries "read"
// alone, unless the probe also finds every interface the bridge calls: all Claude session
// methods, or Codex tool schemas that accept what the bridge passes. Then it carries "send"
// too. A Codex manager class with every reply method adds "answer", an app server that
// knows every MCP request "mcp", and its archive tool "archive". Only names
// and schemas are checked and no message is sent, so Codex managed creation
// and permission changes still need a real validation or a package from GitHub.
const READ_PROBE_MS = 2 * 60 * 1000;
async function codexToolSchemas() {
  const rpc = new PipeRpc(await discoverToolPipe());
  try {
    const { tools } = await rpc.request("tools/list", { threadStartKind: "all" }, 15000);
    return (tools ?? []).filter((tool) => ["read_thread", "send_message_to_thread", "set_thread_archived"].includes(tool.name))
      .map(({ name, inputSchema }) => ({ name, inputSchema: { type: inputSchema?.type, required: inputSchema?.required ?? [],
        properties: Object.fromEntries(Object.keys(inputSchema?.properties ?? {}).map((key) => [key, true])) } }));
  } finally { rpc.close(); }
}
export async function readFallback(app, { service = coordinator, discoverBuild = discover, open = openChannel, check = assertBuild, toolSchemas = codexToolSchemas,
  lock = path.join(router, "canary", "runner.json") } = {}) {
  if (!["codex", "claude"].includes(app)) throw Error("Unsupported desktop");
  const runId = randomUUID();
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  await service.locked(() => {
    const owner = readJson(lock, null);
    if (owner && owner.expiresAt > Date.now() && service.alive(owner.pid))
      throw Error("Another validation is in progress");
    atomicJson(lock, { runId, expiresAt: Date.now() + READ_PROBE_MS, pid: process.pid });
  });
  let channel;
  try {
    const candidate = await discoverBuild(app);
    channel = await open(candidate, undefined, runId, READ_PROBE_MS);
    const probe = await channel.call("probe");
    if (!probe?.connected) throw Error(app + " read probe failed");
    const evidence = { connected: true, at: new Date().toISOString(), ...(probe.version ? { version: probe.version } : {}), ...(probe.transport ? { transport: probe.transport } : {}) };
    if (app === "claude") Object.assign(evidence, { methods: probe.methods ?? [], sessionMap: probe.sessionMap === true });
    else {
      if (candidate.interfaces?.managerMethods) evidence.managerMethods = candidate.interfaces.managerMethods;
      if (probe.appServer) evidence.appServer = probe.appServer;
      // Without readable schemas the build still gets its reads.
      try { evidence.tools = await toolSchemas(); } catch (error) { evidence.toolsError = String(error.message).slice(0, 200); }
    }
    await check(candidate);
    const p = candidate.profile;
    if (adapterDigest(candidate.adapterRoot, p.adapterFiles) !== p.adapterDigest)
      throw Error("Candidate adapter changed during the read probe");
    const capabilities = interfaceCapabilities(app, evidence), full = capabilities.includes("send");
    if (app === "claude" && probe.version) p.manifests.claude.desktopVersion = probe.version;
    p.id = p.id.replace(/-candidate$/, (full ? "-api-" : "-read-") + runId.slice(0, 8));
    p.coreApiVersion = 1;
    p.capabilities = capabilities;
    p.evidence = {
      baseline: full ? "Structural match and every live interface the bridge calls; no message was sent"
        : "Structural match and one live read-only probe; not validated for sending",
      stage: full ? "interface-verified" : "read-verified",
      runId,
      seed: p.evidence.seed,
      rules: INTERFACE_RULES[app],
      probe: evidence,
    };
    atomicJson(path.join(candidate.folder, "profile.json"), p);
    return { package: candidate.folder, profileId: p.id, seed: p.evidence.seed, capabilities };
  } finally {
    channel?.close();
    await service.locked(() => {
      if (readJson(lock, null)?.runId === runId) fs.rmSync(lock, { force: true });
    });
  }
}
