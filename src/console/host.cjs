// Console sidecar for shells that are not Node (the Tauri host). It speaks newline-delimited
// JSON on stdin/stdout and opens no port, so the router token never leaves this process and
// there is nothing for a web page to reach.
//   shell -> host   {"id": 1, "method": "queue", "args": []}
//   host  -> shell  {"id": 1, "result": ...} or {"id": 1, "error": "..."}
//   host  -> shell  {"ask": 2, "op": "confirm" | "pickFolder", "title", "detail", "ok", "cancel"}   (owner decisions)
//   shell -> host   {"answer": 2, "value": ...}
//   host  -> shell  {"op": "notify", "title": "...", "body": "..."}
const readline = require("node:readline");
const core = require("./console-core.cjs");

function createHost(input, output, methods) {
  const waiting = new Map();
  let asks = 0;
  const send = (message) => output.write(JSON.stringify(message) + "\n");
  const ask = (op, payload) => new Promise((resolve) => {
    const n = ++asks;
    waiting.set(n, resolve);
    send({ ask: n, op, ...payload });
  });
  const shell = {
    confirm: (title, detail, labels) => ask("confirm", { title, detail, ...labels }).then((value) => value === true),
    pickFolder: (title) => ask("pickFolder", { title }).then((value) => (typeof value === "string" && value ? value : null)),
    notify: (title, body) => send({ op: "notify", title, body }),
  };
  async function receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    if (Number.isInteger(message.answer)) {
      const resolve = waiting.get(message.answer);
      waiting.delete(message.answer);
      return resolve?.(message.value);
    }
    if (!Number.isInteger(message.id)) return;
    if (typeof message.method !== "string" || !Object.hasOwn(methods, message.method))
      return send({ id: message.id, error: "Unknown console method" });
    try {
      const args = Array.isArray(message.args) ? message.args : [];
      send({ id: message.id, result: (await methods[message.method](...args)) ?? null });
    } catch (error) {
      send({ id: message.id, error: String(error?.message ?? error) });
    }
  }
  const lines = readline.createInterface({ input });
  lines.on("line", (line) => void receive(line));
  // A shell that goes away closes stdin: every owner question still open is a refusal.
  lines.on("close", () => { for (const resolve of waiting.values()) resolve(null); waiting.clear(); });
  return { shell, lines };
}

if (require.main === module) {
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  const host = createHost(process.stdin, process.stdout, { ...core.handlers, "tray-status": core.trayStatus });
  core.attach(host.shell);
  host.lines.on("close", () => process.exit(0));
  // A second console pointed at a live installation for inspection must not run its own watch.
  if (!process.env.DESKTOP_BRIDGE_CONSOLE_NO_WATCH) core.startWatch();
}
module.exports = { createHost };
