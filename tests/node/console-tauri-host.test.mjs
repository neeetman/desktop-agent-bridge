import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

// The Tauri prototype runs main.cjs behind a stand-in electron module. These
// checks cover that stand-in and the line protocol, not main.cjs itself.
const require = createRequire(import.meta.url);
const consoleDir = fileURLToPath(new URL('../../src/console/', import.meta.url));
const {createHost} = require(path.join(consoleDir, 'tauri-host.cjs'));

function fakeConsole() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dab-tauri-host-'));
  fs.writeFileSync(path.join(dir, 'tray.cjs'), 'throw Error("the real tray must not load");\n');
  fs.writeFileSync(path.join(dir, 'main.cjs'), `
    const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeTheme } = require("electron");
    const tray = require("./tray.cjs").installTray(() => {}, async () => ({}));
    const win = new BrowserWindow({});
    app.whenReady().then(() => {
      ipcMain.handle("bridge:sender", (e) => e.sender === win.webContents && e.senderFrame.url === ${JSON.stringify(pathToFileURL(path.join(dir, 'index.html')).href)});
      ipcMain.handle("bridge:args", (_e, ...args) => args.length);
      ipcMain.handle("bridge:confirm", async () => (await dialog.showMessageBox(win, { title: "t", detail: "d" })).response);
      ipcMain.handle("bridge:copy", (_e, v) => { clipboard.writeText(v); });
      ipcMain.handle("bridge:theme", (_e, v) => { nativeTheme.themeSource = v; return nativeTheme.themeSource; });
      ipcMain.handle("bridge:fail", () => { throw Error("boom"); });
      ipcMain.handle("bridge:tray", () => typeof tray.show);
    });
  `);
  return path.join(dir, 'main.cjs');
}

async function started() {
  const sent = [];
  const host = createHost({send: (msg) => sent.push(msg), mainPath: fakeConsole()});
  host.start();
  await new Promise((resolve) => setImmediate(resolve));
  const call = async (id, call, args = []) => {
    await host.handle(JSON.stringify({id, call, args}));
    return sent.find((msg) => msg.id === id);
  };
  return {host, sent, call};
}

test('calls reach main.cjs handlers with the sender main.cjs checks, and errors come back as messages', async () => {
  const {call} = await started();
  assert.deepEqual(await call(1, 'sender'), {id: 1, ok: true, value: true});
  assert.deepEqual(await call(2, 'args', ['a', null]), {id: 2, ok: true, value: 2});
  assert.deepEqual(await call(3, 'fail'), {id: 3, ok: false, error: 'boom'});
  assert.deepEqual(await call(4, 'missing'), {id: 4, ok: false, error: 'Unknown console call: missing'});
  assert.deepEqual(await call(5, 'tray'), {id: 5, ok: true, value: 'function'});
});

test('dialogs wait for the shell to answer, and clipboard and theme are passed on', async () => {
  const {host, sent, call} = await started();
  const pending = call(1, 'confirm');
  await new Promise((resolve) => setImmediate(resolve));
  const ask = sent.find((msg) => msg.ask === 'confirm');
  assert.equal(ask.title, 't');
  await host.handle(JSON.stringify({rid: ask.rid, value: true}));
  assert.deepEqual(await pending, {id: 1, ok: true, value: 1});

  await call(2, 'copy', ['hello']);
  assert.ok(sent.some((msg) => msg.event === 'clipboard' && msg.text === 'hello'));
  assert.deepEqual(await call(3, 'theme', ['dark']), {id: 3, ok: true, value: 'dark'});
  assert.ok(sent.some((msg) => msg.event === 'theme' && msg.value === 'dark'));
});

test('the Tauri shim offers every call the Electron preload offers', () => {
  const methods = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/^\s+(\w+):\s*(?:\(|\w+\s*=>)/gm)].map((m) => m[1]).sort();
  const preload = methods(path.join(consoleDir, 'preload.cjs'));
  const shim = methods(fileURLToPath(new URL('../../src-tauri/bridge-shim.js', import.meta.url)));
  assert.ok(preload.length > 10);
  assert.deepEqual(shim, preload);
});
