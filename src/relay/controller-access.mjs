// Controller access levels (docs/multi-node-relay.md §11.5): what each roster controller may do on
// this machine. The file is local only; a controller missing from it is treated like a peer node.
// watch: the owner's state view (decisions, chats waiting for their person, messages to check)
// without commands or reads past the exposure list. For a software controller, which must not be owner.
export const ACCESS_LEVELS = Object.freeze(['none', 'peer', 'watch', 'owner']);
export const DEFAULT_ACCESS = 'peer';
const CONTROLLER_ID = /^c_[a-z2-7]{26}$/;

export function validateAccess(config) {
  if (config === null || config === undefined) return { version: 1, controllers: {} };
  if (typeof config !== 'object' || config.version !== 1 || !config.controllers || typeof config.controllers !== 'object' || Array.isArray(config.controllers))
    throw new Error('controller-access.json must be {version:1, controllers:{...}}');
  for (const [id, entry] of Object.entries(config.controllers)) {
    if (!CONTROLLER_ID.test(id)) throw new Error(`controller-access: ${id} is not a controller id`);
    if (!entry || !ACCESS_LEVELS.includes(entry.level)) throw new Error(`controller-access: ${id} level must be none|peer|watch|owner`);
  }
  return config;
}

// A broken file must not widen access: it reads as "every controller is a peer".
export function accessLevel(config, controllerId) {
  let valid;
  try { valid = validateAccess(config); } catch { return DEFAULT_ACCESS; }
  return valid.controllers[controllerId]?.level ?? DEFAULT_ACCESS;
}
