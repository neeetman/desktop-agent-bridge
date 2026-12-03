// Local operator opt-in for maintenance that touches every Codex chat at once:
// the global MCP reload in certification and helper replacement on activation.
// Off by default: any protected chat blocks those operations. When the operator
// sets allowIdleProtectedMaintenance=true in the machine-local settings file, a
// protected chat no longer blocks them by its presence; the operation still runs
// only after the native probe confirms that every loaded chat, protected ones
// included, is idle and has no pending approval. Peer requests cannot change it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SETTING = "allowIdleProtectedMaintenance";

export function settingsFile(home = process.env.DESKTOP_BRIDGE_SETTINGS_HOME || os.homedir()) {
  return path.join(home, ".desktop-session-bridge", "settings.json");
}

export function idleProtectedMaintenance(file = settingsFile()) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))?.[SETTING] === true;
  } catch {
    // A missing, unreadable or malformed file keeps the strict default.
    return false;
  }
}
