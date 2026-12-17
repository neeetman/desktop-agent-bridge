import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

// Closed console windows must release their renderer processes: the main
// window and the tray preview are destroyed on close and created again on demand.
const require = createRequire(import.meta.url);
const consoleDir = fileURLToPath(new URL('../../src/console/', import.meta.url));

class FakeWindow {
  static all = [];
  constructor(options) {
    this.options = options; this.handlers = {}; this.destroyed = false; this.visible = false; this.minimized = false;
    this.webContents = {send() {}, setWindowOpenHandler() {}, on() {}, session: {setPermissionRequestHandler() {}}};
    FakeWindow.all.push(this);
  }
  on(name, fn) { (this.handlers[name] ??= []).push(fn); return this; }
  once(name, fn) { return this.on(name, fn); }
  emit(name, ...args) { for (const fn of this.handlers[name] ?? []) fn(...args); }
  removeMenu() {}
  loadFile() { this.emit('ready-to-show'); return Promise.resolve(); }
  loadURL() { return Promise.resolve(); }
  show() { this.visible = true; }
  focus() {}
  isFocused() { return false; }
  isVisible() { return this.visible; }
  isMinimized() { return this.minimized; }
  restore() { this.minimized = false; }
  setBounds() {}
  isDestroyed() { return this.destroyed; }
  close() { this.destroyed = true; this.visible = false; this.emit('closed'); }
}
const live = () => FakeWindow.all.filter((w) => !w.destroyed);

function electron(extra = {}) {
  return {
    BrowserWindow: FakeWindow, nativeTheme: {}, ipcMain: {on() {}, handle() {}},
    screen: {getCursorScreenPoint: () => ({x: 500, y: 500}), getDisplayNearestPoint: () => ({workArea: {x: 0, y: 0, width: 1920, height: 1040}})},
    ...extra,
  };
}

test('the tray preview is destroyed when it hides and a click opens the console through showMain', async () => {
  FakeWindow.all = [];
  const handlers = {};
  let opened = 0;
  class Tray { constructor() {} setToolTip() {} on(name, fn) { handlers[name] = fn; } destroy() {} }
  const module = {exports: {}};
  const context = {module, exports: module.exports, __dirname: consoleDir, setTimeout, require(name) {
    if (name === 'electron') return electron({Tray, app: {on() {}, quit() {}}});
    return require(name);
  }};
  vm.runInNewContext(fs.readFileSync(path.join(consoleDir, 'tray.cjs'), 'utf8'), context);
  const tray = module.exports.installTray(() => { opened++; }, async () => ({label: 'ok'}));

  handlers['right-click']();
  await new Promise(setImmediate);
  assert.equal(live().length, 1, 'right-click opens one preview');
  const [preview] = live();
  preview.emit('blur');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(live().length, 0, 'a preview that loses focus is destroyed, not hidden');

  handlers['right-click']();
  await new Promise(setImmediate);
  assert.equal(live().length, 1, 'the next right-click builds a fresh preview');
  tray.show();
  assert.equal(live().length, 0, 'opening the console closes the preview');
  assert.equal(opened, 1);
});

test('closing the console window destroys it and the tray reopens a new one', async () => {
  FakeWindow.all = [];
  const appHandlers = {};
  const app = {setName() {}, setPath() {}, getPath: () => process.cwd(), requestSingleInstanceLock: () => false, quit() {}, on(name, fn) { appHandlers[name] = fn; }};
  const context = {__dirname: consoleDir, process, console, require(name) {
    if (name === 'electron') return electron({app});
    return require(name);
  }};
  vm.runInNewContext(fs.readFileSync(path.join(consoleDir, 'main.cjs'), 'utf8') +
    '\nglobalThis.api={showWindow,current:()=>window};', context);
  const {showWindow, current} = context.api;

  showWindow();
  const first = current();
  assert.ok(first && first.visible, 'the first call creates and shows the window');
  showWindow();
  assert.equal(live().length, 1, 'an open window is reused');

  first.close();
  assert.equal(current(), null, 'a closed window is released');
  showWindow();
  assert.notEqual(current(), first, 'reopening builds a new window');
  assert.equal(live().length, 1);
});

test('the renderer stops polling the queue while the window is hidden', () => {
  const source = fs.readFileSync(path.join(consoleDir, 'renderer.js'), 'utf8');
  assert.doesNotMatch(source, /setInterval\(queue,/);
  assert.match(source, /setInterval\(\(\) => \{ if \(!document\.hidden\) void queue\(\); \}, 3000\)/);
  assert.match(source, /addEventListener\("visibilitychange"/);
});
