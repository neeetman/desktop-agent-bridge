const fs = require("node:fs/promises");
const path = require("node:path");
const healthSnapshot = require("../core/health-snapshot.cjs");

module.exports = function createHealthReader({ root, local, read }) {
  const file = "runtime/router/state.json";
  let cached;
  return async function latestHealth() {
    // /v1/health would initiate native probes. Only ask for existing samples.
    const snapshot = await local("runtime/router/connection.json", "/v1/health/snapshot", 2000).catch(() => null);
    if (snapshot?.health && typeof snapshot.health === "object") return healthSnapshot(snapshot.health);

    // Offline or older router. A delta snapshot keeps health in its envelope.
    // The separate history base is unnecessary even when it cannot be read.
    // Keep only the projection and invalidate it on replacement or modification.
    try {
      const stat = await fs.stat(path.join(root, file), { bigint: true });
      const key = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
      if (cached?.key === key) return cached.health;
      const saved = await read(file);
      const state = Object.hasOwn(saved, "routerDelta") ? (saved.routerDelta === 1 ? saved.state : null) : saved;
      const health = healthSnapshot(state?.health);
      cached = { key, health };
      return health;
    } catch {
      cached = null;
      return {};
    }
  };
};
