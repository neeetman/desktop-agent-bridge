#!/usr/bin/env node
// Experimental controller for Gemini Desktop's injected main-process bridge.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PAGE_MEDIA_HELPER_PATH,
  ensureBridge,
  evaluateInGemini,
  findMainProcesses,
  ping,
  publicHealth,
  readConnection,
  rpc,
  stopBridge,
} from "../../src/adapters/gemini/gemini-v8.mjs";

function option(argv, name) {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1];
  const prefixed = argv.find((item) => item.startsWith(`--${name}=`));
  return prefixed ? prefixed.slice(name.length + 3) : undefined;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function resolveConnection(argv = process.argv.slice(2)) {
  const requested = option(argv, "pid");
  if (requested !== undefined) {
    const pid = Number(requested);
    const connection = readConnection(pid);
    return { connection, health: await ping(connection) };
  }
  const rows = findMainProcesses();
  for (const row of rows) {
    try {
      const connection = readConnection(row.pid);
      const health = await ping(connection, 2000);
      return { connection, health };
    } catch {
      // Try other browser processes, then report that the bridge is absent.
    }
  }
  return null;
}

function print(value) {
  if (typeof value === "string") {
    try {
      process.stdout.write(`${JSON.stringify(JSON.parse(value), null, 2)}\n`);
      return;
    } catch {
      // Plain text is a valid page evaluation result.
    }
  }
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value, null, 2)}\n`);
}

function usage() {
  process.stdout.write([
    "Usage: node scripts/dev/gemini-v8.mjs <command> [options]",
    "",
    "  install [--pid N]             Attach v8host to verified Gemini 1.29.3",
    "  status [--pid N]              Show bridge and WebContents status",
    "  contents [--pid N]            List Gemini HTML WebContents",
    "  eval <file|-> [--wc N]        Evaluate JavaScript in the default page",
    "  page-status                   Inspect Gemini page and generated media",
    "  image \"<prompt>\"              Submit an image request through page JS",
    "  music \"<prompt>\"              Submit a short instrumental music request",
    "  stop [--pid N]                Remove the in-process bridge",
    "",
  ].join("\n"));
}

async function main() {
  const argv = process.argv.slice(2);
  const command = argv[0] || "help";
  if (command === "help" || command === "--help" || command === "-h") {
    usage();
    return;
  }
  if (command === "install") {
    const pidText = option(argv, "pid");
    const result = await ensureBridge(pidText === undefined ? {} : { pid: Number(pidText) });
    print({
      ok: true,
      installed: true,
      existing: result.existing,
      pid: result.pid,
      attempts: result.attempts,
      health: publicHealth(result.health),
    });
    return;
  }
  const found = await resolveConnection(argv);
  if (command === "status") {
    print(found
      ? { ok: true, installed: true, pid: found.connection.pid, health: publicHealth(found.health) }
      : { ok: true, installed: false });
    return;
  }
  if (!found) throw Object.assign(Error("Gemini V8 bridge is not installed"), { code: "bridge_missing" });
  const installPageHelper = async () => {
    const raw = await evaluateInGemini(found.connection, readFileSync(PAGE_MEDIA_HELPER_PATH, "utf8"));
    const result = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!result?.ok || !result.installed) {
      throw Object.assign(Error(result?.error || "Gemini page helper could not be installed"), {
        code: result?.code || "page_helper_failed",
      });
    }
  };
  if (command === "contents") {
    const result = await rpc(found.connection, "/v1/contents");
    print({ ok: true, contents: result.contents });
    return;
  }
  if (command === "eval") {
    const file = argv[1];
    if (!file || file.startsWith("--")) throw Object.assign(Error("eval needs a script file or -"), { code: "bad_arguments" });
    const expression = file === "-" ? await readStdin() : readFileSync(resolve(file), "utf8");
    const wcText = option(argv, "wc");
    const timeoutText = option(argv, "timeout-ms");
    const value = await evaluateInGemini(found.connection, expression, {
      ...(wcText === undefined ? {} : { webContentsId: Number(wcText) }),
      ...(timeoutText === undefined ? {} : { timeoutMs: Number(timeoutText) }),
    });
    print(value);
    return;
  }
  if (command === "page-status") {
    await installPageHelper();
    const value = await evaluateInGemini(found.connection, "globalThis.__DAB_GEMINI_MEDIA_V1__.status()");
    print(value);
    return;
  }
  if (command === "image" || command === "music") {
    const prompt = argv[1];
    if (!prompt || prompt.startsWith("--")) {
      throw Object.assign(Error(`${command} needs a single-line prompt`), { code: "bad_arguments" });
    }
    await installPageHelper();
    const value = await evaluateInGemini(
      found.connection,
      `globalThis.__DAB_GEMINI_MEDIA_V1__.submit(${JSON.stringify({ kind: command, prompt })})`,
      { timeoutMs: 30000 },
    );
    print(value);
    return;
  }
  if (command === "stop") {
    await stopBridge(found.connection);
    print({ ok: true, stopped: true, pid: found.connection.pid });
    return;
  }
  throw Object.assign(Error(`unknown command: ${command}`), { code: "bad_arguments" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${JSON.stringify({
      ok: false,
      code: error?.code || "command_failed",
      error: String(error?.message || error),
    })}\n`);
    process.exitCode = 1;
  });
}
