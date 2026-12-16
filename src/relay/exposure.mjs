// Exposure rules (docs/multi-node-relay.md §10): what remote nodes may list and
// message on this machine. Default deny; protected threads are never exposed.
const ACTIONS = new Set(['list', 'read', 'message']);
const APPS = new Set(['codex', 'claude', 'deepseek', 'antigravity']);

export function validateExposure(config) {
  if (config === null || config === undefined) return { version: 1, rules: [] };
  if (typeof config !== 'object' || config.version !== 1 || !Array.isArray(config.rules)) throw new Error('exposure.json must be {version:1, rules:[...]}');
  for (const [index, rule] of config.rules.entries()) {
    const where = `exposure rule ${index}`;
    if (!Array.isArray(rule.peers) || !rule.peers.length || !rule.peers.every(peer => typeof peer === 'string' && peer)) throw new Error(`${where}: peers must list node ids, names or "*"`);
    if (!APPS.has(rule.app)) throw new Error(`${where}: app must be codex|claude|deepseek|antigravity`);
    if (!Array.isArray(rule.allow) || !rule.allow.length || !rule.allow.every(action => ACTIONS.has(action))) throw new Error(`${where}: allow must list any of "list", "read", "message"`);
    const threads = rule.threads ?? [], projects = rule.projects ?? [];
    if (!Array.isArray(threads) || !Array.isArray(projects) || !threads.length && !projects.length) throw new Error(`${where}: list threads or projects`);
    if (![...threads, ...projects].every(value => typeof value === 'string' && value)) throw new Error(`${where}: threads and projects must be strings`);
  }
  return config;
}

const normalizePath = value => typeof value === 'string' ? value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : null;
const inProject = (folder, project) => {
  const target = normalizePath(folder), root = normalizePath(project);
  return !!target && !!root && (target === root || target.startsWith(root + '/'));
};

// peer: {nodeId, name}; thread: {id, cwd?, projectId?}; protectedIds: thread ids never exposed.
export function exposed(config, { peer, app, thread, action, protectedIds = [] }) {
  if (!thread?.id || protectedIds.includes(thread.id)) return false;
  return (config?.rules ?? []).some(rule =>
    rule.app === app && rule.allow.includes(action) &&
    rule.peers.some(entry => entry === '*' || entry === peer.nodeId || entry === peer.name) &&
    ((rule.threads ?? []).includes(thread.id) ||
      (rule.projects ?? []).some(project => inProject(thread.cwd, project) || inProject(thread.projectId, project))));
}
