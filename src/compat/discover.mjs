import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parse } from "acorn";
import { ancestor, simple } from "acorn-walk";
import { sourcePath } from "../lib/paths.mjs";
import {
  adapterDigest,
  atomicJson,
  coordinator,
  ROOT,
} from "./compatibility.mjs";
import { generated, CODEX_MANAGER_METHODS } from "./capability-checks.mjs";

const PEER_HELPER = "claude-peer-send.cjs";

function* chunks(file) {
  const header = Buffer.alloc(16);
  const fd = fs.openSync(file, "r");
  try {
    if (fs.readSync(fd, header, 0, 16, 0) !== 16)
      throw Error("Invalid ASAR header");
    const length = header.readUInt32LE(12),
      base = 8 + header.readUInt32LE(4);
    if (!length || length > 32 * 1024 * 1024 || base < 16 + length)
      throw Error("Unsupported ASAR header");
    const read = (position, size) => {
      const data = Buffer.alloc(size);
      if (fs.readSync(fd, data, 0, size, position) !== size)
        throw Error("Truncated ASAR");
      return data.toString("utf8");
    };
    const files = JSON.parse(read(16, length)).files?.[".vite"]?.files?.build
      ?.files;
    if (!files) throw Error("Unsupported desktop bundle layout");
    for (const [name, entry] of Object.entries(files)) {
      if (!/^[\w.-]+\.js$/.test(name) || entry.offset === undefined) continue;
      if (
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0 ||
        entry.size > 96 * 1024 * 1024
      )
        throw Error("Unsupported chunk size");
      yield [
        ".vite/build/" + name,
        read(base + Number(entry.offset), entry.size),
      ];
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Codex 26.1117+ forks this bundle as an Electron utility process that owns the
// app server connection and the conversation manager. Main-process profiles reach
// it via Codex's RPC proxy/registry; host="app-server-host" profiles inject directly.
const APP_SERVER_HOST_FILE = /^\.vite\/build\/app-server-host\.js$/;

export const REQUIRED_V8_EXPORTS = Object.freeze([
  "?New@Integer@v8@@SA?AV?$Local@VInteger@v8@@@2@PEAVIsolate@2@H@Z",
  "?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ",
  "?NewFromUtf8@String@v8@@SA?AV?$MaybeLocal@VString@v8@@@2@PEAVIsolate@2@PEBDW4NewStringType@2@H@Z",
  "?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z",
  "?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z",
  "?Utf8Length@String@v8@@QEBA_KPEAVIsolate@2@@Z",
  "?WriteUtf8@String@v8@@QEBA_KPEAVIsolate@2@PEAD_KHPEA_K@Z",
]);

export function verifyV8Exports(peFile, required = REQUIRED_V8_EXPORTS) {
  const fd = fs.openSync(peFile, "r");
  try {
    const readAt = (position, size) => {
      const buf = Buffer.alloc(size);
      if (fs.readSync(fd, buf, 0, size, position) !== size)
        throw Error("Truncated PE image: " + path.basename(peFile));
      return buf;
    };
    const dos = readAt(0, 64);
    if (dos.readUInt16LE(0) !== 0x5a4d)
      throw Error("Invalid PE MZ header in " + path.basename(peFile));
    const peOffset = dos.readUInt32LE(0x3c);
    const coff = readAt(peOffset, 24);
    if (coff.readUInt32LE(0) !== 0x00004550)
      throw Error("Invalid PE signature in " + path.basename(peFile));
    const sectionCount = coff.readUInt16LE(6),
      optSize = coff.readUInt16LE(20);
    if (optSize < 120 || sectionCount === 0 || sectionCount > 128)
      throw Error("Unsupported PE64 header in " + path.basename(peFile));
    const opt = readAt(peOffset + 24, optSize);
    if (opt.readUInt16LE(0) !== 0x020b)
      throw Error("Expected x64 PE32+ module: " + path.basename(peFile));
    const exportRva = opt.readUInt32LE(112),
      exportSize = opt.readUInt32LE(116);
    if (!exportRva || !exportSize)
      throw Error("Missing V8 export table in " + path.basename(peFile));
    const secBuf = readAt(peOffset + 24 + optSize, sectionCount * 40);
    const sections = [];
    for (let i = 0; i < sectionCount; i++) {
      const base = i * 40;
      sections.push({
        vsize: secBuf.readUInt32LE(base + 8),
        va: secBuf.readUInt32LE(base + 12),
        rsize: secBuf.readUInt32LE(base + 16),
        rptr: secBuf.readUInt32LE(base + 20),
      });
    }
    const rvaToOffset = (rva) => {
      for (const s of sections) {
        const span = Math.max(s.vsize, s.rsize);
        if (rva >= s.va && rva < s.va + span) return s.rptr + (rva - s.va);
      }
      throw Error("Export RVA outside PE sections in " + path.basename(peFile));
    };
    const expDir = readAt(rvaToOffset(exportRva), 40);
    const numNames = expDir.readUInt32LE(24),
      namesRva = expDir.readUInt32LE(32);
    if (!numNames || !namesRva || numNames > 500000)
      throw Error("Invalid export name directory in " + path.basename(peFile));
    const namePtrs = readAt(rvaToOffset(namesRva), numNames * 4);
    const offsets = new Array(numNames);
    let minOff = Infinity,
      maxOff = 0;
    for (let i = 0; i < numNames; i++) {
      const off = rvaToOffset(namePtrs.readUInt32LE(i * 4));
      offsets[i] = off;
      if (off < minOff) minOff = off;
      if (off > maxOff) maxOff = off;
    }
    const fileSize = fs.fstatSync(fd).size;
    const exported = new Set();
    if (maxOff >= minOff && maxOff - minOff <= 8 * 1024 * 1024) {
      const chunkLen = Math.min(fileSize - minOff, maxOff - minOff + 512);
      const pool = readAt(minOff, chunkLen);
      for (const off of offsets) {
        const rel = off - minOff;
        const nul = pool.indexOf(0, rel);
        if (nul > rel) exported.add(pool.toString("ascii", rel, nul));
      }
    } else {
      for (const off of offsets) {
        const buf = readAt(off, Math.min(512, fileSize - off));
        const nul = buf.indexOf(0);
        if (nul > 0) exported.add(buf.toString("ascii", 0, nul));
      }
    }
    const missing = required.filter((sym) => !exported.has(sym));
    if (missing.length) {
      throw Error(
        "Missing required V8 exports in " +
          path.basename(peFile) +
          ": " +
          missing.join(", "),
      );
    }
    return { module: path.basename(peFile), verifiedExports: required.length };
  } finally {
    fs.closeSync(fd);
  }
}
// Claude's own send_message tool builds a peer message as
//   body = M.v(N.c(text)); envelope = N.o(from, name, body);
//   manager.sendPeerMessage(target, envelope, {origin: {kind: "peer", ..., body}})
// Follow that call site to the modules and exports the bridge must reuse. Anything
// other than exactly one such site leaves peerSend out of the candidate.
export function locatePeer(files) {
  const hits = [];
  for (const [file, source] of files) {
    if (!source.includes("sendPeerMessage(") || !source.includes('kind:"peer"')) continue;
    const tree = parse(source, { ecmaVersion: "latest", sourceType: "commonjs" });
    const aliases = new Map();
    simple(tree, {
      VariableDeclarator(n) {
        const init = n.init;
        if (n.id.type === "Identifier" && init?.type === "CallExpression" && init.callee.name === "require" &&
            typeof init.arguments[0]?.value === "string" && init.arguments[0].value.startsWith("./"))
          aliases.set(n.id.name, path.posix.join(path.posix.dirname(file), init.arguments[0].value));
      },
    });
    const member = (node) => node?.type === "CallExpression" && node.callee.type === "MemberExpression" &&
      node.callee.object.type === "Identifier" && node.callee.property.type === "Identifier" && !node.callee.computed
      ? { object: node.callee.object.name, property: node.callee.property.name } : null;
    ancestor(tree, {
      CallExpression(n, parents) {
        if (member(n)?.property !== "sendPeerMessage" || n.arguments.length !== 3 || n.arguments[1].type !== "Identifier") return;
        const origin = n.arguments[2].type === "ObjectExpression" &&
          n.arguments[2].properties.find((x) => x.key?.name === "origin")?.value;
        if (origin?.type !== "ObjectExpression" ||
            !origin.properties.some((x) => x.key?.name === "kind" && x.value.value === "peer")) return;
        const originBody = origin.properties.find((x) => x.key?.name === "body")?.value;
        const scope = parents.findLast((x) => /Function/.test(x.type) && x !== n);
        if (!scope) return;
        const declared = new Map();
        simple(scope.body, { VariableDeclarator(d) { if (d.id.type === "Identifier") declared.set(d.id.name, d.init); } });
        const envelope = declared.get(n.arguments[1].name), build = member(envelope);
        if (!build || envelope.arguments.length !== 3 || envelope.arguments[2].type !== "Identifier") return;
        const bodyName = envelope.arguments[2].name;
        if (originBody?.type !== "Identifier" || originBody.name !== bodyName) return;
        const bodyInit = declared.get(bodyName), mention = member(bodyInit), escape = member(bodyInit?.arguments?.[0]);
        if (!mention || !escape || escape.object !== build.object) return;
        const envelopeModule = aliases.get(build.object), mentionModule = aliases.get(mention.object);
        if (!envelopeModule || !mentionModule) return;
        hits.push({ envelopeModule, buildExport: build.property, escapeExport: escape.property, mentionModule, mentionExport: mention.property });
      },
    });
  }
  return hits.length === 1 ? hits[0] : null;
}
const memberName = (m) =>
  m.key?.type === "PrivateIdentifier" ? null : (m.key?.name ?? m.key?.value);

// found.managerMethods: what the bridge calls, as far as the Codex class with most of it has it. The live manager
// client is an RPC proxy that claims every name, so only the bundle can tell.
export function locate(app, files, found = {}) {
  const hits = { connection: [], manager: [], session: [], proxy: [], registry: [] };
  const sources = new Map();
  for (const [file, source] of files) {
    if (app === "claude" && source.includes("sendPeerMessage(")) sources.set(file, source);
    if (
      app === "claude"
        ? !source.includes("claudeCodeSessionManager")
        : !source.includes("sendAppServerRequest") &&
          !source.includes("addConversationStateCallback")
    )
      continue;
    const tree = parse(source, {
      ecmaVersion: "latest",
      sourceType: "commonjs",
    });
    if (app === "claude") {
      simple(tree, {
        AssignmentExpression(n) {
          if (
            n.operator === "=" &&
            n.left.object?.name === "exports" &&
            n.left.property?.name === "claudeCodeSessionManager" &&
            n.right.type === "Identifier" &&
            /\bcliPid\b/.test(source)
          )
            hits.session.push(file);
        },
      });
    } else {
      ancestor(tree, {
        Class(n, parents) {
          const instance = n.body.body.filter((m) => !m.static);
          const methods = new Set(
            instance
              .filter((m) => m.type === "MethodDefinition" && m.kind === "method")
              .map(memberName),
          );
          // Fields and getters count for proxies whose members are arrow functions.
          const members = new Set(instance.map(memberName));
          const getters = new Set(
            instance.filter((m) => m.kind === "get").map(memberName),
          );
          const module = parents.findLast(
            (p) =>
              p.type === "Property" &&
              Number.isSafeInteger(p.key.value) &&
              p.value.type === "FunctionExpression",
          );
          if (!module) return;
          const known = CODEX_MANAGER_METHODS.filter((k) => members.has(k));
          if (known.length > (found.managerMethods?.length ?? 0)) found.managerMethods = known;
          const row = { file, id: module.key.value, name: n.id?.name };
          if (
            [
              "sendAppServerRequest",
              "registerInternalNotificationHandler",
              "readThread",
            ].every((k) => methods.has(k))
          )
            hits.connection.push(row);
          if (
            row.name &&
            [
              "addConversationStateCallback",
              "getConversation",
              "addApprovalRequestListener",
            ].every((k) => methods.has(k)) &&
            (["startConversation","resumeConversation"].every(k=>methods.has(k)) ||
             ["getConversationOrThrow","addConversationCallback"].every(k=>methods.has(k)))
          )
            hits.manager.push(row);
          if (
            row.name &&
            !APP_SERVER_HOST_FILE.test(file) &&
            methods.has("sendAppServerRequest") &&
            !methods.has("readThread") &&
            getters.has("hostId") &&
            ["readThread", "registerInternalNotificationHandler", "getConnectionState"].every((k) => members.has(k))
          )
            hits.proxy.push(row);
          if (
            row.name &&
            !APP_SERVER_HOST_FILE.test(file) &&
            // Only what the bridge calls, and one method that tells this class apart: a build that
            // drops something else must not read as one without a registry.
            ["getCurrent", "entryForToken"].every((k) => methods.has(k))
          )
            hits.registry.push(row);
        },
      });
    }
  }
  function one(key) {
    if (hits[key].length !== 1)
      throw Error(
        "Manual analysis required: found " +
          hits[key].length +
          " matches for " +
          key,
      );
    return hits[key][0];
  }
  if (app === "claude") {
    const peerSend = locatePeer(sources);
    return { sessionModule: one("session"), workerPidField: "cliPid", ...(peerSend ? { peerSend } : {}) };
  }
  const connection = one("connection");
  if (!APP_SERVER_HOST_FILE.test(connection.file)) {
    const manager = one("manager");
    return {
      connectionModule: connection.file,
      connectionModuleId: connection.id,
      managerModuleId: manager.id,
      managerClass: manager.name,
    };
  }
  // The connection lives in the app server host; main holds its proxy and the manager registry.
  const proxy = one("proxy"),
    registry = one("registry");
  return {
    connectionModule: proxy.file,
    connectionModuleId: proxy.id,
    connectionClass: proxy.name,
    registryModuleId: registry.id,
    registryClass: registry.name,
  };
}

export async function discover(
  app,
  { service = coordinator, root = ROOT } = {},
) {
  const { apps } = await service.doctor(app),
    observed = apps[app],
    build = observed.runningBuild;
  if (!build || (observed.code && observed.code !== "BUILD_UNSUPPORTED"))
    throw Error(observed.error || "No running build");
  const version = build.executable.match(/_(\d+(?:\.\d+){3})_x64__/i)?.[1];
  if (!version)
    throw Error("Manual analysis required: unknown running package version");
  const profiles = service.profiles().filter((row) => row.profile.app === app);
  if (
    profiles.some(
      ({ profile: p, staleSeed }) =>
        p.revoked && !staleSeed && p.hashes.asarSha256 === build.hashes.asarSha256,
    )
  )
    throw Error("Revoked build");
  const seed = profiles
    .filter(
      ({ profile: p }) =>
        !p.revoked &&
        !generated(p) &&
        (app === "codex"
          ? p.manifests.execution?.connectionModuleId
          : p.manifests.claude?.transport === "main-renderer-rpc"),
    )
    .sort((a, b) =>
      b.profile.packageVersion.localeCompare(a.profile.packageVersion, "en", {
        numeric: true,
      }),
    )[0];
  if (!seed) throw Error("No compatible baseline adapter available");
  const v8Binary =
    app === "codex"
      ? path.join(path.dirname(build.executable), "chrome.dll")
      : build.executable;
  verifyV8Exports(v8Binary);
  const asar = path.join(path.dirname(build.executable), "resources/app.asar");
  const interfaces = {},
    contract = locate(app, chunks(asar), interfaces);
  const p = structuredClone(seed.profile);
  p.packageVersion = version;
  p.hashes = build.hashes;
  p.id =
    app +
    "-" +
    version +
    "-" +
    build.hashes.asarSha256.slice(0, 16) +
    "-candidate";
  for (const [kind, m] of Object.entries(p.manifests)) {
    Object.assign(m, build.hashes);
    if (app === "claude") {
      delete m.peerSend;
      Object.assign(m, contract, {
        desktopVersion: version.replace(/\.0$/, ""),
      });
    }
    else {
      Object.assign(m, {
        version,
        connectionModule: contract.connectionModule,
        connectionModuleId: contract.connectionModuleId,
      });
      for (const key of ["host", "connectionClass", "registryModuleId", "registryClass", "managerModuleId", "managerClass"])
        delete m[key];
      if (contract.connectionClass) m.connectionClass = contract.connectionClass;
      if (kind === "execution") Object.assign(m, contract);
    }
  }
  p.evidence = {
    baseline: "Unverified structural candidate",
    stage: "candidate",
    seed: seed.profile.id,
  };
  const folder = path.join(
    root,
    "runtime/candidates",
    app,
    crypto.randomUUID(),
  );
  const adapterRoot = path.join(folder, "adapter");
  fs.mkdirSync(adapterRoot, { recursive: true });
  for (const name of p.adapterFiles)
    fs.copyFileSync(
      sourcePath(seed.adapterRoot, name),
      path.join(adapterRoot, name),
    );
  if (adapterDigest(adapterRoot, p.adapterFiles) !== p.adapterDigest)
    throw Error("Baseline adapter digest changed");
  // Native peer delivery runs from its own helper file, which only a candidate whose
  // build has the peer call site carries; its bytes come from this checkout.
  p.adapterFiles = p.adapterFiles.filter((name) => name !== PEER_HELPER);
  if (app === "claude" && contract.peerSend) {
    p.adapterFiles.push(PEER_HELPER);
    fs.copyFileSync(sourcePath(root, PEER_HELPER), path.join(adapterRoot, PEER_HELPER));
  }
  p.adapterDigest = adapterDigest(adapterRoot, p.adapterFiles);
  atomicJson(path.join(folder, "candidate.json"), p);
  return { folder, profile: p, adapterRoot, build, contract, interfaces };
}
