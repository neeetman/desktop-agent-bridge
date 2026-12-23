// Sharing (docs/multi-node-relay.md §10): what other machines may list, read and message here.
// Machines in the roster belong to one owner and see every chat, unless restrictNodes limits
// them to the rules. Controllers always follow the rules. Protected threads are never shared.
const NODE_ID = /^n_[a-z2-7]{26}$/;
const ACTIONS = new Set(['list', 'read', 'message']);
const APPS = new Set(['codex', 'claude', 'deepseek', 'antigravity']);

export function validateExposure(config) {
  if (config === null || config === undefined) return { version: 1, rules: [] };
  if (typeof config !== 'object' || config.version !== 1 || !Array.isArray(config.rules)) throw new Error('exposure.json must be {version:1, rules:[...]}');
  if (config.restrictNodes !== undefined && typeof config.restrictNodes !== 'boolean') throw new Error('exposure.json: restrictNodes must be true or false');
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

const openTo = (config, peer) => !!config && config.restrictNodes !== true && NODE_ID.test(peer?.nodeId ?? '');
// Whether this peer could be allowed the action on any chat of the app: saves asking the app when not.
export const mayShare = (config, { peer, app, action }) => openTo(config, peer) ||
  (config?.rules ?? []).some(rule => rule.app === app && rule.allow.includes(action));

// peer: {nodeId, name}; thread: {id, cwd?, projectId?}; protectedIds: thread ids never exposed.
export function exposed(config, { peer, app, thread, action, protectedIds = [] }) {
  if (!thread?.id || protectedIds.includes(thread.id)) return false;
  return openTo(config, peer) || (config?.rules ?? []).some(rule =>
    rule.app === app && rule.allow.includes(action) &&
    rule.peers.some(entry => entry === '*' || entry === peer.nodeId || entry === peer.name) &&
    ((rule.threads ?? []).includes(thread.id) ||
      (rule.projects ?? []).some(project => inProject(thread.cwd, project) || inProject(thread.projectId, project))));
}
