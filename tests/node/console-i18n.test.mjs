import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {collect, LANGUAGES} from '../../scripts/dev/i18n-messages.mjs';

const consoleRoot = new URL('../../src/console/', import.meta.url);
const require = createRequire(import.meta.url);
// A copy of its own: the language is module state that other code in this process may share.
function load() {
  const scope = vm.createContext({});
  for (const file of ['locale-en.js', 'i18n.js']) vm.runInContext(fs.readFileSync(new URL(file, consoleRoot), 'utf8'), scope);
  return scope.I18n;
}

test('every text of the console has a translation, and none is left over', () => {
  const {messages, stray} = collect();
  assert.deepEqual(stray, [], 'texts of the page that are not in tr()');
  assert.ok(messages.length > 700);
  const slots = text => [...new Set([...text.matchAll(/\{(\d+)/g)].map(match => match[1]))].sort();
  for (const language of LANGUAGES) {
    const catalog = require(`../../src/console/locale-${language}.js`);
    assert.deepEqual(messages.filter(key => !catalog[key]?.trim()), [], language + ': missing');
    assert.deepEqual(Object.keys(catalog).filter(key => !messages.includes(key)), [], language + ': left over');
    for (const [key, value] of Object.entries(catalog)) {
      assert.deepEqual(slots(value), slots(key), key);
      assert.doesNotMatch(value, /[<>"]/, 'translations go into markup and attributes: ' + key);
      if (key !== '简体中文') assert.doesNotMatch(value, /[\u3001-\u3011\u3400-\u9fff\uff01-\uff5e]/, key);
    }
  }
});

test('Chinese is the source; English picks plurals and drops empty parts', () => {
  const i18n = load();
  assert.equal(i18n.tr('{0} 个会话在忙', 2), '2 个会话在忙');
  i18n.set('en');
  assert.equal(i18n.tr('{0} 个会话在忙', 1), '1 chat busy');
  assert.equal(i18n.tr('{0} 个会话在忙', 2), '2 chats busy');
  assert.equal(i18n.tr('已应用 {0} 项改动。{1}{2}', 1, '', ''), '1 change made.');
  assert.equal(i18n.tr('{0}：{1}', '$&', 'x'), '$&: x', 'values are inserted as they are');
  assert.equal(i18n.tr('没有这一条'), '没有这一条');
  assert.throws(() => i18n.set('xx'));
});

test('finished service texts are recognised; the owner\'s own words are not touched', () => {
  const i18n = load();
  const busy = '正在从 GitHub 获取 Codex 适配包（开始于 10:00:00），请等待完成后再操作。';
  assert.equal(i18n.text(busy), busy);
  i18n.set('en');
  assert.equal(i18n.text(busy), 'In progress: Get the Codex adapter package from GitHub (since 10:00:00). Wait until it is done.');
  assert.equal(i18n.text('桌面桥接：消息投递受阻（codex）'), 'Desktop bridge: Message delivery is blocked (codex)');
  assert.equal(i18n.text('+ laptop 可列出、投递 codex 的 2 个会话和1 个项目'), '+ laptop · List, Deliver: 2 chats and 1 project of codex');
  assert.equal(i18n.text('原生接口已就绪。\n\n当前版本已有适配包。'), 'The native interface is ready.\n\nThis version already has an adapter package.');
  assert.equal(i18n.text('这是一句目录里没有的话'), '这是一句目录里没有的话');
  assert.equal(JSON.stringify(i18n.deep({name: '消息', path: 'D:/会话', error: '路由在线', list: [{label: '在线', title: '在线'}]})),
    JSON.stringify({name: '消息', path: 'D:/会话', error: 'Router online', list: [{label: 'Online', title: '在线'}]}));
});

test('the language follows the system until one is chosen', () => {
  const i18n = load();
  assert.equal(i18n.pick(null, 'zh-TW'), 'zh');
  assert.equal(i18n.pick(null, 'de-DE'), 'en');
  assert.equal(i18n.pick('zh', 'en-US'), 'zh');
  assert.equal(i18n.pick('xx', 'en-US'), 'en');
});
