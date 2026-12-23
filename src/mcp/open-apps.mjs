// Which desktop apps are open on this machine right now. A bridge service keeps answering while its
// app is closed, so its health does not tell. Only facts are reported: an app nobody watches is left out.
import { fileURLToPath } from 'node:url';
import { projectURL, sourcePath } from '../lib/paths.mjs';
import { readJson } from '../lib/json-storage.mjs';
import { antigravityPaths, discoverHub } from '../adapters/antigravity/antigravity-native.mjs';

// The supervisor writes its state every few seconds; an older file is from one that stopped.
const SUPERVISOR_FRESH_MS = 60000;
const ROOT = fileURLToPath(projectURL(''));
export const readSupervisor = (root = ROOT) => readJson(sourcePath(root, 'runtime/supervisor/state.json'), null);

export async function openApps({ now = Date.now(), supervisor = readSupervisor,
  hub = () => discoverHub({ daemon: antigravityPaths().daemon }) } = {}) {
  const open = {};
  try {
    const state = supervisor();
    if (now - state?.lastTickAt < SUPERVISOR_FRESH_MS) for (const [app, row] of Object.entries(state.apps ?? {})) open[app] = !!row?.pid;
  } catch {}
  try { open.antigravity = !!(await hub()).hub; } catch {}
  return open;
}
