import assert from 'node:assert/strict';
import test from 'node:test';
import {EventEmitter} from 'node:events';
import lab from '../../scripts/dev/shared-runtime/lab-workspace.cjs';

// The suite does not load Electron or open a window.
function fixture(argv = []) {
  const all = [], attached = new Set();
  class View {
    constructor({webPreferences}) {
      all.push(this);
      this.prefs = webPreferences;
      this.webContents = Object.assign(new EventEmitter(), {
        loadURL:async url => {this.url = url;},
        close:() => {this.closed = true;},
        isDestroyed:() => !!this.closed,
        setWindowOpenHandler:handler => {this.open = handler;},
        session:{
          setPermissionRequestHandler:handler => {this.request = handler;},
          setPermissionCheckHandler:handler => {this.check = handler;},
          webRequest:{onBeforeRequest:handler => {this.before = handler;}},
        },
      });
    }
    setVisible(value) { this.visible = value; }
    setBounds(bounds) { this.bounds = bounds; }
  }
  const win = {
    contentView:{addChildView:view => attached.add(view),removeChildView:view => attached.delete(view)},
    getContentSize:() => [900,600], setTitle() {},
  };
  const workspace = lab.workspace({win, WebContentsView:View, pages:lab.mode(argv), onFailure:assert.fail});
  return {all, attached, win, workspace};
}

test('synthetic pages use distinct temporary storage and disallow navigation, permissions and Node', () => {
  const {all} = fixture();
  assert.equal(all.length,5);
  assert.equal(new Set(all.map(view => view.prefs.partition)).size,5);
  for (const view of all) {
    const p = view.prefs;
    assert.match(p.partition,/^lab-[A-E]$/);
    assert.ok(p.sandbox && p.contextIsolation && p.webSecurity);
    assert.ok(!p.nodeIntegration && !p.preload && !p.webviewTag && !p.javascript);
    assert.match(view.url,/^data:text\/html;charset=utf-8,/);
    assert.match(decodeURIComponent(view.url),/default-src 'none'/);
    assert.equal(view.open().action,'deny');
    assert.equal(view.check(),false);
    view.request(null,'camera', answer => assert.equal(answer,false));
    let prevented = false;
    view.webContents.emit('will-navigate',{preventDefault:() => {prevented=true;}});
    assert.equal(prevented,true);
    for (const url of [view.url,'file:///ignored','https://example.invalid/','data:text/html,other'])
      view.before({url}, response => assert.equal(response.cancel, url !== view.url));
  }
});

test('switch, release, recreate, warm and close retain at most one visible page', () => {
  const {workspace, attached, all, win} = fixture();
  const active = () => [...attached].filter(view => view.visible);
  assert.deepEqual(active(),[all[0]]);
  workspace.select('C');
  assert.deepEqual(active(),[all[2]]);
  workspace.releaseIdle();
  assert.equal(workspace.loaded(),'C');
  assert.equal(attached.size,1);
  assert.equal(all.filter(view => view.closed).length,4);
  assert.equal(all[2].closed,undefined);
  workspace.select('A');
  assert.equal(all.length,6);
  assert.deepEqual(active(),[all[5]]);
  assert.equal(all[0].url,all[5].url);
  win.getContentSize = () => [720,500];
  workspace.resize();
  assert.deepEqual(all[5].bounds,{x:0,y:0,width:720,height:500});
  workspace.warm();
  assert.equal(workspace.loaded(),'ABCDE');
  assert.equal(attached.size,5);
  assert.deepEqual(active(),[all[5]]);
  workspace.close();
  assert.ok(all.every(view => view.closed));
});

test('standalone baseline loads exactly the matching page and rejects arbitrary sources', () => {
  const shared = fixture();
  for (const [i,label] of lab.mode([]).entries()) {
    const {all,workspace} = fixture(['--single='+label]);
    workspace.warm();
    assert.equal(all.length,1);
    assert.equal(all[0].url,shared.all[i].url);
    assert.throws(() => workspace.select('unlisted'));
  }
  assert.throws(() => lab.mode(['--single=file:///test']));
  assert.throws(() => lab.mode(['--single=A','--single=B']));
});

test('memory snapshots preserve KiB units and unavailable fields', () => {
  const metrics = [{memory:{workingSetSize:110,privateBytes:60}},{memory:{workingSetSize:80,privateBytes:52}}];
  assert.deepEqual(lab.memory(metrics),{processes:2,workingSetKiB:190,privateBytesKiB:112});
  delete metrics[0].memory.privateBytes;
  assert.equal(lab.memory(metrics).privateBytesKiB,null);
});
