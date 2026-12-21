// The console's view of the other machines (docs/multi-node-relay.md §12.1): this computer's
// software controller logs in to the relay and keeps each node's latest state slot. What a node
// puts in it is that node's choice (§11.5): at watch or owner it lists the chats waiting for their
// person. Read-only: no commands, no roster changes, and nothing is written to disk, because the
// relay hands every slot over again at each login.
import path from 'node:path';
import { SoftController } from './soft-controller.mjs';
import { Controller } from '../controller/controller.mjs';
import { member } from './roster.mjs';

class MemoryStore {
  constructor(values) { this.values = new Map(Object.entries(values)); }
  async get(key) { return this.values.get(key); }
  async set(key, value) { this.values.set(key, value); }
}

export const WATCH_RETRY = Object.freeze({ firstMs: 5000, maxMs: 60000 });

export class ControllerWatch {
  constructor({ directory, soft, WebSocketImpl = globalThis.WebSocket, log = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
    Object.assign(this, { directory, soft, WebSocketImpl, log, sleep });
    this.stopped = false; this.retryMs = WATCH_RETRY.firstMs; this.lastError = null;
  }

  async start() {
    const soft = this.soft ?? await new SoftController(path.join(this.directory, 'controller')).load();
    const store = new MemoryStore({
      profile: { version: 1, relayUrl: soft.stored.relayUrl, relayOrigin: soft.stored.relayOrigin, public: soft.entry },
      device: { signKey: soft.keys.signKey, boxKey: soft.keys.boxKey },
      chain: soft.chain(), view: { nodes: {}, alerts: {} },
    });
    this.controller = await new Controller({ store, WebSocketImpl: this.WebSocketImpl, onEvent: event => this.onEvent(event) }).load();
    this.running = this.loop();
    return this;
  }

  // Reconnects after a drop. The relay keeps one connection per identity, newest wins: pause()
  // while this computer's CLI signs in as the same controller (a rename), so neither ends the other.
  async loop() {
    while (!this.stopped) {
      if (this.paused) { await new Promise(resolve => { this.wake = resolve; }); continue; }
      try {
        await this.controller.connect();
        this.retryMs = WATCH_RETRY.firstMs; this.lastError = null;
        await this.controller.connection?.closed;
      } catch (error) { this.lastError = error.code ?? error.message; this.log({ event: 'watch.connect_failed', error: this.lastError }); }
      if (this.stopped) break;
      if (this.paused) continue;
      await this.sleep(this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, WATCH_RETRY.maxMs);
    }
  }

  onEvent(event) {
    if (event.type === 'revoked') { this.stopped = true; this.lastError = 'REVOKED'; }
  }

  stop() { this.stopped = true; this.controller?.close(); this.wake?.(); }
  pause() { this.paused = true; this.controller?.close(); }
  resume() { this.paused = false; this.retryMs = WATCH_RETRY.firstMs; const wake = this.wake; this.wake = null; wake?.(); }

  get connected() { return !!this.controller?.connection; }

  // One row per node that has published a state to this controller, newest knowledge kept.
  states() {
    const controller = this.controller;
    if (!controller) return [];
    return Object.entries(controller.view?.nodes ?? {}).map(([nodeId, row]) => ({
      nodeId, name: member(controller.roster, nodeId)?.name ?? row.state?.node?.name ?? null, at: row.at ?? null, state: row.state ?? null,
    }));
  }
}
