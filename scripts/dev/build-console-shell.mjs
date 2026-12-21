// Builds the Tauri console host and places it where `desktop-agent-bridge console` looks:
// runtime/windows/console-shell/bridge-console.exe, with console-shell.json beside it
// naming this checkout's sidecar script and the Node that runs it.
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw Error("The console host is built for Windows");
const root = fileURLToPath(new URL("../..", import.meta.url));
const crate = path.join(root, "src", "console-shell");
const target = path.join(root, "runtime", "console-shell", "target");
const output = path.resolve(process.argv[2] ?? path.join(root, "runtime", "windows", "console-shell"));
const home = path.join(os.homedir(), ".cargo", "bin", "cargo.exe");
const cargo = process.env.CARGO || (spawnSync("cargo", ["--version"], { windowsHide: true }).status === 0 ? "cargo" : home);
// The window and tray icon are compiled into the crate, and cargo does not notice when only
// icons/icon.ico changed; rebuilding just this crate (not its dependencies) picks it up.
spawnSync(cargo, ["clean", "--release", "--package", "bridge-console", "--target-dir", target], { cwd: crate, stdio: "inherit", windowsHide: true });
const built = spawnSync(cargo, ["build", "--release", "--locked", "--target-dir", target], { cwd: crate, stdio: "inherit", windowsHide: true });
if (built.error) throw Error("Rust (cargo) is required to build the console host: " + built.error.message);
if (built.status !== 0) process.exit(built.status ?? 1);
await mkdir(output, { recursive: true });
const executable = path.join(output, "bridge-console.exe");
await copyFile(path.join(target, "release", "bridge-console.exe"), executable);
await writeFile(path.join(output, "console-shell.json"), JSON.stringify({
  host: path.join(root, "src", "console", "host.cjs"),
  node: process.execPath,
}, null, 2) + "\n");
console.log(executable);
