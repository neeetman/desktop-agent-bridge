// Controller-side helpers for the experimental Gemini Desktop V8 bridge.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const SUPPORTED_GEMINI = Object.freeze({
  version: "1.29.3",
  electron: "45.7.0",
  node: "24.23.0",
  v8: "15.6.75.95-electron.18c05e8c3054c304",
  appAsarSha256: "0D97F88904B821AD0B771E0FD134541170806F697780D503D0C635F7982916A4",
});

export const PROJECT_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
export const V8INJECT_PATH = join(
  PROJECT_ROOT,
  "native",
  "v8host",
  "build",
  "release",
  "bin",
  "v8inject.exe",
);
export const BOOTSTRAP_PATH = fileURLToPath(new URL("./gemini-main-bootstrap.cjs", import.meta.url));
export const PAGE_MEDIA_HELPER_PATH = fileURLToPath(new URL("./gemini-page-media.js", import.meta.url));
export const PULSE_SCRIPT_PATH = join(PROJECT_ROOT, "scripts", "dev", "gemini-v8-trigger.ps1");

export function localAppData(env = process.env) {
  return env.LOCALAPPDATA || tmpdir();
}

export function stateDirectory(env = process.env) {
  return join(localAppData(env), "DAB-Gemini-V8");
}

export function connectionPath(pid, env = process.env) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("invalid_pid");
  return join(stateDirectory(env), `connection-${pid}.json`);
}

export function readConnection(pid, env = process.env) {
  const file = connectionPath(pid, env);
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw Object.assign(Error("Gemini V8 bridge is not installed"), { code: "bridge_missing" });
  }
  if (
    value?.pid !== pid ||
    !Number.isInteger(value.port) ||
    value.port < 1 ||
    value.port > 65535 ||
    typeof value.token !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.token)
  ) {
    throw Object.assign(Error("Gemini V8 connection file is invalid"), { code: "bridge_invalid" });
  }
  return value;
}

export async function rpc(connection, route, options = {}) {
  const method = options.method || (options.body === undefined ? "GET" : "POST");
  const timeoutMs = options.timeoutMs ?? 30000;
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${connection.port}${route}`, {
      method,
      headers: {
        authorization: `Bearer ${connection.token}`,
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const code = error?.name === "TimeoutError" ? "bridge_timeout" : "bridge_unreachable";
    throw Object.assign(Error(code), { code, cause: error });
  }
  const text = await response.text();
  let value = null;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    // A non-JSON response can only come from a broken or foreign listener.
  }
  if (!response.ok || !value?.ok) {
    const code = typeof value?.code === "string" ? value.code : `http_${response.status}`;
    throw Object.assign(Error(value?.error || code), { code });
  }
  return value;
}

export function ping(connection, timeoutMs = 3000) {
  return rpc(connection, "/health", { timeoutMs });
}

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex").toUpperCase();
}

export function inspectInstalledGemini(env = process.env) {
  const directory = join(
    localAppData(env),
    "Google",
    "Gemini",
    `app-${SUPPORTED_GEMINI.version}`,
  );
  const executable = join(directory, "Gemini.exe");
  const asar = join(directory, "resources", "app.asar");
  const installed = existsSync(executable) && existsSync(asar);
  const actualAsarSha256 = installed ? sha256File(asar) : null;
  return {
    directory,
    executable,
    asar,
    installed,
    actualAsarSha256,
    supported: installed && actualAsarSha256 === SUPPORTED_GEMINI.appAsarSha256,
  };
}

function powershellPath(env = process.env) {
  return join(
    env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

export function findMainProcesses(env = process.env) {
  if (process.platform !== "win32") throw Error("gemini_v8_windows_only");
  const command = [
    "$ErrorActionPreference='Stop'",
    "$rows=@(Get-CimInstance Win32_Process -Filter \"Name='Gemini.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object {",
    "  $gp=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue",
    "  $hwnd=0; if($gp){ $hwnd=[long]$gp.MainWindowHandle }",
    "  [pscustomobject]@{ pid=[int]$_.ProcessId; executable=[string]$_.ExecutablePath; window=$hwnd }",
    "})",
    "foreach($row in $rows){ $row | ConvertTo-Json -Compress }",
  ].join("\n");
  const output = execFileSync(
    powershellPath(env),
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", windowsHide: true, timeout: 20000 },
  );
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

export function verifyMainProcess(meta, env = process.env) {
  const installed = inspectInstalledGemini(env);
  if (!installed.installed) {
    throw Object.assign(Error("Gemini Desktop 1.29.3 is not installed"), { code: "gemini_not_installed" });
  }
  if (!installed.supported) {
    throw Object.assign(Error("Gemini app.asar does not match the verified 1.29.3 build"), {
      code: "unsupported_gemini_build",
    });
  }
  if (resolve(meta.executable).toLowerCase() !== resolve(installed.executable).toLowerCase()) {
    throw Object.assign(Error("the selected Gemini process is not the verified installation"), {
      code: "unsupported_gemini_executable",
    });
  }
  if (!meta.window) {
    throw Object.assign(Error("Gemini has no main window to pulse for V8 injection"), {
      code: "gemini_window_missing",
    });
  }
  return installed;
}

export function pulseMainWindow(pid, delayMs = 1100, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellPath(env),
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        PULSE_SCRIPT_PATH,
        "-ProcessId",
        String(pid),
        "-DelayMs",
        String(delayMs),
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    child.once("error", reject);
    child.once("close", (code) => resolve(code === 0));
  });
}

export function runInjectorOnce(pid, env = process.env, triggerDelayMs = 1100) {
  return new Promise((resolve, reject) => {
    const workDir = join(stateDirectory(env), "jobs");
    mkdirSync(workDir, { recursive: true });
    const child = spawn(
      V8INJECT_PATH,
      [
        "--pid",
        String(pid),
        "--module",
        "Gemini.exe",
        "--script-file",
        BOOTSTRAP_PATH,
        "--timeout-ms",
        "15000",
        "--work-dir",
        workDir,
      ],
      { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    const triggered = pulseMainWindow(pid, triggerDelayMs, env);
    child.once("close", async (exitCode) => {
      const triggerOk = await triggered.catch(() => false);
      const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      let result = null;
      for (let index = lines.length - 1; index >= 0 && !result; index -= 1) {
        try {
          result = JSON.parse(lines[index]);
        } catch {
          // Keep scanning for the injector's final JSON line.
        }
      }
      if (!result) {
        resolve({
          ok: false,
          code: "injector_no_result",
          error: stderr.trim() || `v8inject exited with code ${exitCode}`,
          triggerOk,
        });
        return;
      }
      result.triggerOk = triggerOk;
      resolve(result);
    });
  });
}

export async function waitForBridge(pid, env = process.env, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const connection = readConnection(pid, env);
      const health = await ping(connection, 1500);
      return { connection, health };
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw Object.assign(
    Error(`Gemini V8 bridge did not become ready: ${lastError?.code || lastError?.message || "unknown"}`),
    { code: lastError?.code || "bridge_not_ready" },
  );
}

// Only consulted for a cold install. Ordinary jobs reuse the existing bridge
// without switching windows. Never restore a minimized app just to attach.
function canPulseWindow(target, env) {
  if (!Number.isSafeInteger(target.window) || !target.window) return false;
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -Name WindowState -Namespace Dab -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);'",
    "$handle=[IntPtr]" + target.window,
    "[Dab.WindowState]::IsWindowVisible($handle) -and ![Dab.WindowState]::IsIconic($handle)",
  ].join("\n");
  try {
    return execFileSync(powershellPath(env),["-NoProfile","-NonInteractive","-Command",script],
      {encoding:"utf8",windowsHide:true,timeout:10000}).trim() === "True";
  } catch { return false; }
}

export async function ensureBridge(options = {}) {
  const env = options.env || process.env;
  const installed = inspectInstalledGemini(env);
  if (!installed.installed) {
    throw Object.assign(Error("Gemini Desktop 1.29.3 is not installed"), { code: "gemini_not_installed" });
  }
  if (!installed.supported) {
    throw Object.assign(Error("Gemini app.asar does not match the verified 1.29.3 build"), {
      code: "unsupported_gemini_build",
    });
  }
  if (!existsSync(V8INJECT_PATH)) {
    throw Object.assign(Error("native/v8host is not built; build the Release preset first"), {
      code: "injector_missing",
    });
  }
  const all = findMainProcesses(env);
  let target = options.pid ? all.find((item) => item.pid === options.pid) : null;
  if (!target && !options.pid) {
    const verified = all.filter((item) => {
      try {
        verifyMainProcess(item, env);
        return true;
      } catch {
        return false;
      }
    });
    if (verified.length === 1) target = verified[0];
    else if (verified.length > 1) {
      throw Object.assign(Error("multiple Gemini main processes found; pass pid explicitly"), {
        code: "gemini_process_ambiguous",
      });
    }
  }
  if (!target) {
    throw Object.assign(Error("verified Gemini main process is not running"), {
      code: "gemini_not_running",
    });
  }
  verifyMainProcess(target, env);

  try {
    const connection = readConnection(target.pid, env);
    const health = await ping(connection, 2000);
    return { installed: true, existing: true, pid: target.pid, health };
  } catch {
    rmSync(connectionPath(target.pid, env), { force: true });
  }

  if (options.preserveMinimized && !canPulseWindow(target,env)) {
    throw Object.assign(Error("Attach Gemini once before minimizing"), {code:"attachment_required"});
  }
  let last = null;
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = await runInjectorOnce(target.pid, env);
    last = result;
    if (!result.ok) {
      if (result.code === "NATIVE_CALLBACK_PENDING" && attempt < attempts) continue;
      throw Object.assign(
        Error(`V8 injection failed: ${result.code || result.error || "unknown"}`),
        { code: result.code || "injection_failed", detail: result },
      );
    }
    let payload = null;
    try {
      payload = JSON.parse(result.output);
    } catch {
      // Report a malformed bootstrap result below.
    }
    if (!payload?.installed) {
      throw Object.assign(
        Error(`Gemini bootstrap did not install: ${payload?.error || "invalid bootstrap response"}`),
        { code: "bootstrap_failed", detail: result },
      );
    }
    const ready = await waitForBridge(target.pid, env);
    return {
      installed: true,
      existing: false,
      pid: target.pid,
      attempts: attempt,
      health: ready.health,
      bootstrap: payload,
    };
  }
  throw Object.assign(Error("V8 injection failed after retries"), {
    code: "injection_failed",
    detail: last,
  });
}

export async function evaluateInGemini(connection, expression, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30000;
  const result = await rpc(connection, "/v1/eval", {
    body: {
      expression,
      ...(options.webContentsId === undefined ? {} : { webContentsId: options.webContentsId }),
      timeoutMs,
    },
    timeoutMs: timeoutMs + 3000,
  });
  return result.value;
}

export async function stopBridge(connection) {
  await rpc(connection, "/v1/shutdown", { body: {}, timeoutMs: 3000 }).catch(() => {});
}

export function publicHealth(health) {
  return {
    ok: health.ok,
    pid: health.pid,
    appVersion: health.appVersion,
    electron: health.electron,
    node: health.node,
    v8: health.v8,
    chrome: health.chrome,
    bridgeVersion: health.bridgeVersion,
    startedAt: health.startedAt,
    contents: health.contents,
  };
}
