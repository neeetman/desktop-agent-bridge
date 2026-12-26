import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOOTSTRAP_PATH,
  PAGE_MEDIA_HELPER_PATH,
  connectionPath,
  evaluateInGemini,
  ping,
  publicHealth,
  rpc,
  stopBridge,
  waitForBridge,
} from "../../src/adapters/gemini/gemini-v8.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dab-gemini-v8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { ...process.env, LOCALAPPDATA: dir };
}

test("connection paths reject non-PID values", () => {
  for (const pid of [0, -1, 1.5, NaN]) assert.throws(() => connectionPath(pid), /invalid_pid/);
});

test("page media helper installs a read-only status facade", async () => {
  const context = vm.createContext({
    document: { title: "Demo", images: [], querySelector: () => null, querySelectorAll: () => [] },
    location: { pathname: "/app/example" },
    getComputedStyle: () => ({ visibility: "visible", display: "block" }),
    setTimeout,
  });
  const startup = JSON.parse(vm.runInContext(readFileSync(PAGE_MEDIA_HELPER_PATH, "utf8"), context));
  assert.equal(startup.installed, true);
  assert.equal(context.__DAB_GEMINI_MEDIA_V1__.status().busy, false);
  await assert.rejects(
    context.__DAB_GEMINI_MEDIA_V1__.submit({ kind: "video", prompt: "test" }),
    (error) => error.code === "invalid_kind",
  );
});

test("bootstrap serves authenticated, Gemini-only page evaluation", async (t) => {
  const env = fixture(t);
  const fakePid = 42424;
  const pages = [
    {
      id: 1,
      type: "window",
      url: "https://gemini.google.com/app/conversation?auth=do-not-expose",
      executeJavaScript: async (expression, userGesture) => ({ expression, userGesture }),
    },
    { id: 2, type: "window", url: "app://bundle/src/top_bar/top_bar.html", executeJavaScript: async () => "no" },
    { id: 3, type: "window", url: "https://gemini.google.com/mini", executeJavaScript: async () => "mini" },
  ];
  const electron = {
    app: { getVersion: () => "1.29.3", getAppPath: () => "/verified/app.asar" },
    webContents: {
      getAllWebContents: () => pages.map((page) => ({
        id: page.id,
        getType: () => page.type,
        getURL: () => page.url,
        isDestroyed: () => false,
        executeJavaScript: page.executeJavaScript,
      })),
    },
  };
  const fakeProcess = {
    pid: fakePid,
    env,
    execPath: process.execPath,
    versions: { electron: "45.7.0", node: "24.23.0", v8: "test", chrome: "test" },
    getBuiltinModule: (name) => name === "module"
      ? { createRequire: () => (id) => id === "electron" ? electron : process.getBuiltinModule("module").createRequire(process.execPath)(id) }
      : process.getBuiltinModule(name),
    once: () => {},
  };
  const sandbox = {
    process: fakeProcess,
    Buffer,
    setTimeout,
    clearTimeout,
    setImmediate,
    console,
    electron,
  };
  const returned = vm.runInNewContext(readFileSync(BOOTSTRAP_PATH, "utf8"), sandbox, {
    filename: "gemini-main-bootstrap.cjs",
  });
  const startup = JSON.parse(returned);
  assert.equal(startup.installed, true, JSON.stringify(startup));
  assert.equal(startup.pid, fakePid);

  let ready;
  try {
    ready = await waitForBridge(fakePid, env, 3000);
    assert.equal(ready.health.ok, true);
    assert.equal(ready.health.electron, "45.7.0");
    assert.equal(ready.connection.token.length, 64);
    assert.deepEqual(await evaluateInGemini(ready.connection, "({answer: 42})"), {
      expression: "({answer: 42})",
      userGesture: true,
    });
    const selected = ready.health.contents.find((item) => item.id === 1);
    assert.equal(selected.url, "https://gemini.google.com/app/conversation");
    assert.equal(selected.eligible, true);
    assert.doesNotMatch(JSON.stringify(publicHealth(ready.health)), /do-not-expose/);

    const unauthorized = await fetch(`http://127.0.0.1:${ready.connection.port}/health`);
    assert.equal(unauthorized.status, 401);
    const browserOrigin = await fetch(`http://127.0.0.1:${ready.connection.port}/health`, {
      headers: { authorization: `Bearer ${ready.connection.token}`, origin: "https://example.invalid" },
    });
    assert.equal(browserOrigin.status, 403);
    await assert.rejects(
      evaluateInGemini(ready.connection, "1 + 1", { webContentsId: 2 }),
      (error) => error.code === "target_not_gemini",
    );
    await assert.rejects(
      evaluateInGemini(ready.connection, ""),
      (error) => error.code === "invalid_expression",
    );
    const contents = await rpc(ready.connection, "/v1/contents");
    assert.deepEqual(contents.contents.map((item) => item.id), [1, 2, 3]);
  } finally {
    if (ready) await stopBridge(ready.connection);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(await ping(ready.connection, 200).then(() => "up", (error) => error.code), "bridge_unreachable");
});
