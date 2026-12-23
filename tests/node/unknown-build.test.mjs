import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  locate,
  discover,
  REQUIRED_V8_EXPORTS,
  verifyV8Exports,
} from "../../src/compat/discover.mjs";
import {
  Compatibility,
  adapterDigest,
  validateProfile,
} from "../../src/compat/compatibility.mjs";
import { canaryReceipt } from "../../src/compat/canary-receipts.mjs";
import {
  checkThreads,
  confirmedTurn,
  cleanupValidationChats,
  hasValidatedArchiveCapability,
} from "../../src/compat/certify.mjs";
import { unknownPair } from "../../src/compat/canary-watch.mjs";

const webpack =
  "exports.modules={104(a){class Q{sendAppServerRequest(){} registerInternalNotificationHandler(){} readThread(){}}},207(){class Renamed{addConversationStateCallback(){} getConversation(){} startConversation(){} resumeConversation(){} addApprovalRequestListener(){}}}}";
test("renamed classes, module numbers and chunk paths are extracted without executing desktop code", () => {
  const file = ".vite/build/new.js",
    source = 'throw Error("must never execute");' + webpack;
  assert.deepEqual(locate("codex", [[file, source]]), {
    connectionModule: file,
    connectionModuleId: 104,
    managerModuleId: 207,
    managerClass: "Renamed",
  });
  assert.throws(
    () =>
      locate("codex", [
        [file, source],
        ["second", source],
      ]),
    /2 matches/,
  );
  assert.throws(
    () =>
      locate("codex", [
        [file, source.replace("startConversation", "startSomethingElse")],
      ]),
    /0 matches/,
  );
  assert.throws(
    () =>
      locate("claude", [
        [file, 'const cliPid="exports.claudeCodeSessionManager"'],
      ]),
    /0 matches/,
  );
});
test("Codex 26.1117 layout: helpers target main's connection proxy and manager registry", () => {
  const host = ".vite/build/app-server-host.js",
    main = ".vite/build/early-bootstrap-916-x.js";
  // The host owns the real connection and manager; main has an RPC proxy whose
  // members are mostly class fields, and the registry of per-host managers.
  const hosted =
    "exports.modules={19229(e,t,r){class aP{sendAppServerRequest(){} registerInternalNotificationHandler(){} readThread(){}}},13994(e,t,r){class cR{addConversationStateCallback(){} addApprovalRequestListener(){}}class _r extends cR{getConversation(){} getConversationOrThrow(){} startConversation(){} resumeConversation(){}}}}";
  const mainSource =
    "exports.modules={89694(e,t,r){class vq{addConversationStateCallback(){} addApprovalRequestListener(){}}class _Q extends vq{getConversation(){} startConversation(){} resumeConversation(){}}" +
    "class RE{#el;getConnectionState=()=>'connected';get hostId(){return this.#el}readThread=()=>{};registerInternalNotificationHandler=()=>{};async sendAppServerRequest(){}}" +
    "class DE{getCurrent(){} entryForToken(){}}}}";
  assert.deepEqual(
    locate("codex", [
      [main, mainSource],
      [host, hosted],
    ]),
    {
      connectionModule: main,
      connectionModuleId: 89694,
      connectionClass: "RE",
      registryModuleId: 89694,
      registryClass: "DE",
    },
  );
  const found = {}, replies = ["UserInputResponse", "CommandExecutionApprovalDecision", "FileChangeApprovalDecision", "PermissionsRequestApprovalResponse"];
  locate("codex", [[main, mainSource], [host, hosted]], found);
  assert.ok(!found.managerMethods?.some((name) => name.startsWith("replyWith")));
  locate("codex", [[main, mainSource], [host, hosted.replace("getConversationOrThrow(){}", replies.map((n) => `get replyWith${n}(){}`).join(" ") + " getConversationOrThrow(){}")]], found);
  assert.equal(found.managerMethods.filter((name) => name.startsWith("replyWith")).length, 4);
  assert.throws(
    () =>
      locate("codex", [
        [main, mainSource.replace("entryForToken", "other")],
        [host, hosted],
      ]),
    /0 matches for registry/,
  );
  assert.throws(
    () =>
      locate("codex", [
        [main, mainSource.replace("get hostId", "get otherId")],
        [host, hosted],
      ]),
    /0 matches for proxy/,
  );
});
function buildPe64WithExports(names) {
  const peOffset = 0x40,
    optSize = 0xf0,
    secTableOffset = peOffset + 24 + optSize,
    rawStart = 0x200,
    sectionVa = 0x1000;
  const expDirOff = 0,
    ptrsOff = 40;
  let cursor = ptrsOff + names.length * 4;
  const nameVas = [];
  const strChunks = [];
  for (const name of names) {
    nameVas.push(sectionVa + cursor);
    const b = Buffer.from(name + "\0", "ascii");
    strChunks.push(b);
    cursor += b.length;
  }
  const rdata = Buffer.alloc(Math.max(0x200, Math.ceil(cursor / 0x200) * 0x200));
  rdata.writeUInt32LE(names.length, expDirOff + 24);
  rdata.writeUInt32LE(sectionVa + ptrsOff, expDirOff + 32);
  nameVas.forEach((va, idx) => rdata.writeUInt32LE(va, ptrsOff + idx * 4));
  let writePos = ptrsOff + names.length * 4;
  for (const b of strChunks) {
    b.copy(rdata, writePos);
    writePos += b.length;
  }
  const hdr = Buffer.alloc(rawStart);
  hdr.writeUInt16LE(0x5a4d, 0);
  hdr.writeUInt32LE(peOffset, 0x3c);
  hdr.writeUInt32LE(0x00004550, peOffset);
  hdr.writeUInt16LE(0x8664, peOffset + 4);
  hdr.writeUInt16LE(1, peOffset + 6);
  hdr.writeUInt16LE(optSize, peOffset + 20);
  const opt = peOffset + 24;
  hdr.writeUInt16LE(0x020b, opt);
  hdr.writeUInt32LE(16, opt + 108);
  hdr.writeUInt32LE(sectionVa + expDirOff, opt + 112);
  hdr.writeUInt32LE(cursor, opt + 116);
  hdr.write(".rdata", secTableOffset, "ascii");
  hdr.writeUInt32LE(cursor, secTableOffset + 8);
  hdr.writeUInt32LE(sectionVa, secTableOffset + 12);
  hdr.writeUInt32LE(rdata.length, secTableOffset + 16);
  hdr.writeUInt32LE(rawStart, secTableOffset + 20);
  return Buffer.concat([hdr, rdata]);
}

test("verifyV8Exports accepts PE64 binaries with required V8 symbols and rejects missing ones", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v8-pe-exports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const validPe = path.join(dir, "Claude.exe");
  fs.writeFileSync(validPe, buildPe64WithExports(REQUIRED_V8_EXPORTS));
  assert.deepEqual(verifyV8Exports(validPe), {
    module: "Claude.exe",
    verifiedExports: REQUIRED_V8_EXPORTS.length,
  });
  const missingPe = path.join(dir, "chrome.dll");
  fs.writeFileSync(
    missingPe,
    buildPe64WithExports(REQUIRED_V8_EXPORTS.slice(1)),
  );
  assert.throws(() => verifyV8Exports(missingPe), /Missing required V8 exports/);
});

test("a previously unknown installed build becomes a quarantined candidate without entering the catalog", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "build-candidate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(
    root,
    "Claude_9.8.7.0_x64__test",
    "app",
    "resources",
  );
  fs.mkdirSync(resources, { recursive: true });
  const source =
    "let manager,cliPid; exports.claudeCodeSessionManager=manager;";
  const header = Buffer.from(
    JSON.stringify({
      files: {
        ".vite": {
          files: {
            build: {
              files: { "new.js": { offset: "0", size: source.length } },
            },
          },
        },
      },
    }),
  );
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(header.length + 8, 4);
  prefix.writeUInt32LE(header.length, 12);
  fs.writeFileSync(
    path.join(resources, "app.asar"),
    Buffer.concat([prefix, header, Buffer.from(source)]),
  );
  fs.writeFileSync(
    path.join(resources, "../Claude.exe"),
    buildPe64WithExports(REQUIRED_V8_EXPORTS),
  );
  fs.mkdirSync(path.join(root, "compat"));
  const bundled=new Compatibility().root;
  const catalog=JSON.parse(fs.readFileSync(path.join(bundled,'compat/catalog.json')));
  const seed=catalog.profiles.map(file=>JSON.parse(fs.readFileSync(path.join(bundled,file)))).find(p=>p.app==='claude'&&!p.revoked&&p.manifests.claude.transport==='main-renderer-rpc');
  fs.writeFileSync(path.join(root, "compat/seed.json"), JSON.stringify(seed));
  fs.writeFileSync(
    path.join(root, "compat/catalog.json"),
    JSON.stringify({ schemaVersion: 1, profiles: ["compat/seed.json"] }),
  );
  for (const name of seed.adapterFiles) {
    const { sourcePath } = await import("../../src/lib/paths.mjs");
    fs.copyFileSync(
      sourcePath(bundled, name),
      path.join(root, name),
    );
  }
  const inventory = async () => ({
    installed: [],
    processes: [
      {
        app: "claude",
        executable: path.join(resources, "../Claude.exe"),
        pid: 1,
        createdAt: "fixture",
      },
    ],
  });
  const service = new Compatibility(root, { inventory });
  const candidate = await discover("claude", { service, root });
  assert.equal(candidate.profile.packageVersion, "9.8.7.0");
  assert.equal(
    candidate.profile.manifests.claude.sessionModule,
    ".vite/build/new.js",
  );
  assert.equal(
    adapterDigest(candidate.adapterRoot, seed.adapterFiles),
    seed.adapterDigest,
  );
  assert.equal(
    (await service.doctor("claude")).apps.claude.code,
    "BUILD_UNSUPPORTED",
  );
  assert.equal(
    fs.existsSync(path.join(candidate.folder, "profile.json")),
    false,
  );
  assert.throws(() => validateProfile(candidate.profile), /live validation/);
});
test("a certified Claude package stays valid when discovery added the peer delivery helper", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "peer-helper-package-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { sourcePath } = await import("../../src/lib/paths.mjs");
  const bundled = new Compatibility().root;
  const catalog = JSON.parse(fs.readFileSync(path.join(bundled, "compat/catalog.json")));
  const seed = catalog.profiles
    .map((file) => JSON.parse(fs.readFileSync(path.join(bundled, file))))
    .find((p) => p.app === "claude" && !p.evidence?.seed && p.manifests.claude.transport === "main-renderer-rpc");
  fs.mkdirSync(path.join(root, "compat"));
  fs.writeFileSync(path.join(root, "compat/seed.json"), JSON.stringify(seed));
  fs.writeFileSync(
    path.join(root, "compat/catalog.json"),
    JSON.stringify({ schemaVersion: 1, profiles: ["compat/seed.json"] }),
  );
  const pack = path.join(root, "candidate"),
    adapterRoot = path.join(pack, "adapter");
  fs.mkdirSync(adapterRoot, { recursive: true });
  for (const name of seed.adapterFiles) {
    fs.copyFileSync(sourcePath(bundled, name), path.join(root, name));
    fs.copyFileSync(sourcePath(bundled, name), path.join(adapterRoot, name));
  }
  const helper = "claude-peer-send.cjs";
  fs.copyFileSync(sourcePath(bundled, helper), path.join(adapterRoot, helper));
  const hashes = { executableSha256: "a".repeat(64), asarSha256: "b".repeat(64) };
  const profile = structuredClone(seed);
  const runId = randomUUID();
  Object.assign(profile, {
    id: "claude-9.8.7.0-bbbbbbbbbbbbbbbb-caps-" + runId.slice(0, 8),
    packageVersion: "9.8.7.0",
    coreApiVersion: 2,
    hashes,
    capabilities: ["read", "send"],
    adapterFiles: [...seed.adapterFiles, helper],
  });
  Object.assign(profile.manifests.claude, hashes, { desktopVersion: "9.8.7" });
  profile.adapterDigest = adapterDigest(adapterRoot, profile.adapterFiles);
  const unchecked = { status: "deferred", reason: "test" };
  profile.evidence = {
    baseline: "test",
    stage: "capability-verified",
    checks: { create: unchecked, permissions: unchecked, mcp: unchecked, peerSend: { status: "failed", reason: "test" } },
    runId,
    validated: profile.capabilities,
    seed: seed.id,
  };
  fs.writeFileSync(path.join(pack, "profile.json"), JSON.stringify(profile));
  const service = new Compatibility(root, { inventory: async () => ({ installed: [], processes: [] }) });
  await service.importPackage(pack);
  const row = () => service.profiles().find((r) => r.profile.id === profile.id);
  assert.equal(row().profile.revoked, false);
  assert.equal(row().staleSeed, undefined);

  // A changed base adapter still retires every package derived from it.
  fs.appendFileSync(path.join(root, seed.adapterFiles[0]), "/* changed */");
  assert.equal(row().staleSeed, true);
  assert.equal(row().profile.revoked, true);
});
test("a running desktop keeps its package when a bridge update changes the adapter, until it restarts", async (t) => {
  const { sourcePath } = await import("../../src/lib/paths.mjs");
  const bundled = new Compatibility().root;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "outdated-adapter-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const catalog = JSON.parse(fs.readFileSync(sourcePath(bundled, "compat/catalog.json"), "utf8"));
  const seed = JSON.parse(fs.readFileSync(sourcePath(bundled, catalog.profiles.find((f) => f.includes("claude-4.16336"))), "utf8"));
  const write = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value)); };
  write(path.join(root, "compat/seed.json"), seed);
  write(path.join(root, "compat/catalog.json"), { schemaVersion: 1, profiles: ["compat/seed.json"] });
  write(path.join(root, "runtime/claude-relay/connection.json"), { token: "fixture" });
  const pack = path.join(root, "candidate"), adapterRoot = path.join(pack, "adapter");
  for (const name of seed.adapterFiles) for (const target of [root, adapterRoot]) {
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(sourcePath(bundled, name), path.join(target, name));
  }
  const executable = path.join(root, "desktop/claude.exe");
  write(executable, "exe"); write(path.join(root, "desktop/resources/app.asar"), "asar");
  const sha = (value) => createHash("sha256").update(value).digest("hex");
  const hashes = { executableSha256: sha("exe"), asarSha256: sha("asar") }, runId = randomUUID();
  const profile = { ...structuredClone(seed), id: "claude-9.9.9.0-test-api-" + runId.slice(0, 8), packageVersion: "9.9.9.0", hashes, capabilities: ["read", "send"] };
  Object.assign(profile.manifests.claude, hashes);
  profile.evidence = { baseline: "test", stage: "interface-verified", runId, seed: seed.id,
    probe: { connected: true, sessionMap: false, methods: ["getSessionList", "getSession", "getTranscriptTail", "getTranscriptPage", "getDetectedProjects", "sendMessage", "start", "setModel", "setEffort"] } };
  write(path.join(pack, "profile.json"), profile);
  const running = { app: "claude", pid: 7, createdAt: "first", executable };
  const service = new Compatibility(root, { inventory: async () => ({ installed: [], processes: [{ ...running }] }), alive: () => true });
  await service.importPackage(pack);
  const before = await service.resolve("claude", "send");
  await service.report("claude", before.binding, "attached");
  const adapter = (await service.doctor("claude")).apps.claude.seedAdapter;

  // The update replaces the adapter and the catalog entry made from it.
  fs.appendFileSync(path.join(root, seed.adapterFiles[0]), "/* changed */");
  write(path.join(root, "compat/seed.json"), { ...seed, id: "claude-4.16336.0.0-next", adapterDigest: adapterDigest(root, seed.adapterFiles) });
  const after = await service.resolve("claude", "send", { lease: true });
  assert.deepEqual(after.binding, before.binding);
  await service.release(after.leaseId);
  const row = (await service.doctor("claude")).apps.claude;
  assert.equal(row.outdatedAdapter, true);
  assert.equal(row.phase, "attached");
  assert.notEqual(row.seedAdapter, adapter);
  // It is not selected for a new process, nor on request.
  await assert.rejects(service.plan("claude", profile.id), { code: "PROFILE_REVOKED" });
  running.createdAt = "second";
  await assert.rejects(service.resolve("claude", "send"), { code: "BUILD_UNSUPPORTED" });
});
test("validation receipt requires the addressed chat, open run, unexpired nonce and explicit ack before reply", (t) => {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "validation-receipt-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = randomUUID(),
    folder = path.join(directory, "canary", run),
    id = "canary-" + run + "-1";
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "open"), "1");
  const to = { app: "claude", threadId: "local_" + randomUUID() },
    row = {
      id,
      to,
      expected: "r",
      expectReply: true,
      expiresAt: Date.now() + 60000,
    };
  const file = path.join(folder, "1.json");
  fs.writeFileSync(file, JSON.stringify(row));
  const call = (route, data) =>
    canaryReceipt(directory, "/v1/" + route, {
      messageId: id,
      from: to,
      text: "r",
      ...data,
    });
  assert.throws(
    () => call("ack", { from: { ...to, threadId: "other" } }),
    /addressed/,
  );
  assert.throws(() => call("reply"), /acknowledged/);
  assert.equal(call("ack").acknowledgedAt, call("ack").acknowledgedAt);
  assert.throws(() => call("reply", { text: "wrong" }), /match/);
  assert.equal(call("reply").messageId, id);
  assert.equal(JSON.parse(fs.readFileSync(file)).replyText, "r");
  fs.writeFileSync(file, JSON.stringify({ ...row, expiresAt: 0 }));
  assert.throws(() => call("ack"), /closed/);
  fs.unlinkSync(path.join(folder, "open"));
  assert.throws(() => call("message", { id }), /closed/);
  assert.equal(call("ack", { messageId: "regular-message" }), null);
});
test("only one new completed native turn with exact marker and all required MCP receipts passes", () => {
  const turns = [
    {
      id: "new",
      status: "completed",
      items: [{ type: "agentMessage", phase: "final_answer", text: "marker" }],
    },
  ];
  const row = { acknowledgedAt: "now", expectReply: true, repliedAt: "now" },
    baseline = new Set(["old"]);
  const check = (t, r = row) =>
    confirmedTurn({ turns: t }, baseline, r, "marker");
  assert.equal(check(turns), "new");
  assert.equal(check([{ ...turns[0], id: "old" }]), null);
  assert.throws(() => check([...turns, { id: "unrelated" }]), /concurrent/);
  assert.throws(() => check(turns, { ...row, repliedAt: null }), /receipt/);
  assert.throws(() => check([{ ...turns[0], items: [] }]), /marker/);
  const ids = { codex: randomUUID(), claude: "local_" + randomUUID() };
  checkThreads(ids, []);
  assert.throws(() => checkThreads(ids, [ids.claude]), /unprotected/);
});
test("automatic validation only runs with two available builds and at least one unsupported fingerprint", () => {
  const runningBuild = { hashes: { a: "hash" } },
    ready = { runningBuild },
    unknown = { runningBuild, code: "BUILD_UNSUPPORTED" };
  assert.equal(unknownPair({ codex: ready, claude: ready }), null);
  assert.equal(
    unknownPair({ codex: unknown, claude: { code: "DESKTOP_NOT_RUNNING" } }),
    null,
  );
  assert.equal(
    unknownPair({
      codex: unknown,
      claude: { ...ready, code: "PROFILE_REVOKED" },
    }),
    null,
  );
  assert.deepEqual(unknownPair({ codex: unknown, claude: ready }).unknown, [
    "codex",
  ]);
});

test("cleanupValidationChats archives only run-created chats, skips unvalidated builds with manual cleanup hint, and never fails certification", async () => {
  const codexMain = randomUUID(),
    codexFullAccess = randomUUID(),
    codexCaller = randomUUID(),
    claudeMain = "local_" + randomUUID(),
    claudeCaller = "local_" + randomUUID();
  const hashes = {
    codex: { executableSha256: "a".repeat(64), chromeSha256: "b".repeat(64), asarSha256: "c".repeat(64) },
    claude: { executableSha256: "d".repeat(64), asarSha256: "e".repeat(64) },
  };

  // 1. Unvalidated build (failed before archive check, no matching profile with archive): skips without writing.
  let archiveWrites = 0;
  const unvalidatedReport = {
    stage: "failed",
    createdThreads: { codex: [codexMain], claude: [claudeMain] },
    codex: { checks: {} },
    claude: { checks: {} },
  };
  await cleanupValidationChats({
    report: unvalidatedReport,
    candidates: { codex: { build: { hashes: hashes.codex } }, claude: { build: { hashes: hashes.claude } } },
    channels: {
      codex: { call: async () => [codexMain] },
      claude: { call: async (m) => { if (m === "archiveCleanup") archiveWrites++; return [claudeMain]; } },
    },
    tools: { archiveThread: async () => { archiveWrites++; } },
    getProtectedIds: () => [],
    getProfiles: () => [],
    assertBuildFn: async () => {},
    sleepFn: async () => {},
  });
  assert.equal(archiveWrites, 0);
  assert.equal(unvalidatedReport.cleanup.codex.status, "skipped_unvalidated");
  assert.equal(unvalidatedReport.cleanup.codex.manualCleanupRequired, true);
  assert.equal(unvalidatedReport.cleanup.claude.status, "skipped_unvalidated");
  assert.equal(unvalidatedReport.cleanup.claude.manualCleanupRequired, true);

  // 2. Validated build (Codex validated in this run + fullAccess helper chat; Claude validated via existing profile on early failure).
  assert.equal(
    hasValidatedArchiveCapability("claude", hashes.claude, {}, [
      { profile: { app: "claude", revoked: false, capabilities: ["read", "send", "archive"], hashes: hashes.claude } },
    ]),
    true,
  );
  const archivedCodex = [],
    archivedClaude = [];
  const validatedReport = {
    stage: "passed",
    createdThreads: { codex: [codexMain, codexCaller], claude: [claudeMain, claudeCaller] },
    codex: { checks: { archive: { status: "passed" } } },
    claude: { checks: {} },
  };
  await cleanupValidationChats({
    report: validatedReport,
    candidates: { codex: { build: { hashes: hashes.codex } }, claude: { build: { hashes: hashes.claude } } },
    initialThreads: { codex: codexCaller, claude: claudeCaller },
    channels: {
      codex: {
        call: async (method, arg) => {
          if (method === "createdIds") return [codexMain, codexFullAccess];
          if (method === "idleCheck") return { threadId: arg, idle: true };
          throw Error("Unexpected " + method);
        },
      },
      claude: {
        call: async (method, arg) => {
          if (method === "createdIds") return [claudeMain];
          if (method === "archiveCleanup") {
            archivedClaude.push(arg);
            return { threadId: arg, archived: true };
          }
          throw Error("Unexpected " + method);
        },
      },
    },
    tools: {
      archiveThread: async (id) => { archivedCodex.push(id); return { ok: true }; },
      rawCall: async (tool) =>
        tool === "list_archived_threads"
          ? { threads: archivedCodex.map((id) => ({ id })) }
          : { threads: [], pinnedThreads: [] },
    },
    getProtectedIds: () => [],
    getProfiles: () => [
      { profile: { app: "claude", revoked: false, capabilities: ["read", "send", "archive"], hashes: hashes.claude } },
    ],
    assertBuildFn: async () => {},
    sleepFn: async () => {},
  });
  // Both disposable Codex chats (create + fullAccess) archived; caller-supplied IDs untouched!
  assert.deepEqual(archivedCodex, [codexMain, codexFullAccess]);
  assert.deepEqual(archivedClaude, [claudeMain]);
  assert.equal(validatedReport.cleanup.codex.status, "archived");
  assert.equal(validatedReport.cleanup.codex.manualCleanupRequired, false);
  assert.equal(validatedReport.cleanup.claude.status, "archived");

  // 3. Protected chat and archive error do not throw; recorded in report.cleanup.
  const partialReport = {
    stage: "passed",
    createdThreads: { codex: [codexMain], claude: [claudeMain] },
    codex: { checks: { archive: { status: "passed" } } },
    claude: { checks: { archive: { status: "passed" } } },
  };
  await cleanupValidationChats({
    report: partialReport,
    candidates: { codex: { build: { hashes: hashes.codex } }, claude: { build: { hashes: hashes.claude } } },
    channels: {
      codex: { call: async () => [codexMain] },
      claude: {
        call: async (method) => {
          if (method === "createdIds") return [claudeMain];
          throw Error("DEFERRED: Claude test chat busy");
        },
      },
    },
    tools: { archiveThread: async () => { throw Error("should not be called for protected"); } },
    getProtectedIds: () => [codexMain],
    getProfiles: () => [],
    assertBuildFn: async () => {},
    sleepFn: async () => {},
  });
  assert.equal(partialReport.stage, "passed");
  assert.equal(partialReport.cleanup.codex.status, "skipped");
  assert.equal(partialReport.cleanup.codex.manualCleanupRequired, true);
  assert.equal(partialReport.cleanup.claude.status, "failed");
  assert.equal(partialReport.cleanup.claude.manualCleanupRequired, true);
});

test("discovery refuses explicitly revoked builds but re-derives one revoked only for a stale seed", async () => {
  const hashes = { executableSha256: "e", asarSha256: "a" };
  const stub = (row) => ({
    doctor: async () => ({ apps: { claude: { code: "BUILD_UNSUPPORTED", runningBuild: { executable: "C:/x/Claude_9.8.7.0_x64__abc/app/Claude.exe", hashes } } } }),
    profiles: () => [row],
  });
  const profile = { app: "claude", revoked: true, hashes };
  await assert.rejects(discover("claude", { service: stub({ profile }) }), { message: "Revoked build" });
  await assert.rejects(
    discover("claude", { service: stub({ profile, staleSeed: true }) }),
    (error) => error.message !== "Revoked build",
  );
});
