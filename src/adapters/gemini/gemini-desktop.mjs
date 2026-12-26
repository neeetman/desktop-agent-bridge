import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { ensureBridge, readConnection, ping, rpc, evaluateInGemini, inspectInstalledGemini,
  findMainProcesses, verifyMainProcess, PAGE_MEDIA_HELPER_PATH, SUPPORTED_GEMINI } from './gemini-v8.mjs';
import { checkMediaTools } from './gemini-artifacts.mjs';
import { reject } from './gemini-queue.mjs';

const helper = readFileSync(PAGE_MEDIA_HELPER_PATH,'utf8');
const input = ({prompt,kind,format,turn,remote}) => ({prompt,kind,format,turn,remote});
const facade = 'globalThis.__DAB_GEMINI_MEDIA_V1__';

export class GeminiDesktop {
  async status() {
    const result = { supportedVersion:SUPPORTED_GEMINI.version, buildVerified:false, runningDesktop:false, attached:false };
    try {
      result.buildVerified = inspectInstalledGemini().supported === true;
      if (!result.buildVerified) return result;
      const processes = findMainProcesses();
      if (processes.length !== 1) return result;
      verifyMainProcess(processes[0]);
      result.runningDesktop = true;
      const h = await ping(readConnection(processes[0].pid));
      result.attached = h.bridgeVersion === 4 && h.pid === processes[0].pid;
      result.renderActive = h.renderActive === true;
      result.windows = h.contents.filter(c => c.eligible && /^https:\/\/gemini\.google\.com\/(?:app(?:\/|$)|image$|music$)/.test(c.url)).length;
    } catch {}
    return result;
  }

  async render(j) {
    const body = {jobId:j.jobId,webContentsId:this.webContentsId};
    this.lease = {connection:this.connection,body};
    await rpc(this.connection,'/v1/render',{body,timeoutMs:5000});
    this.renewAt = Date.now() + 60000;
  }

  async release() {
    const lease = this.lease;
    this.lease = null;
    this.connection = null;
    if (lease) await rpc(lease.connection,'/v1/render',{
      body:{...lease.body,release:true},timeoutMs:5000
    }).catch(() => {}); // Independent deadline in Electron covers a lost client.
  }

  async checkFrames() {
    // A functioning JS event loop alone doesn't mean Chromium is rendering.
    const ready = await evaluateInGemini(this.connection,
      'new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(document.visibilityState==="visible"))))',
      {webContentsId:this.webContentsId,timeoutMs:5000}).catch(() => false);
    if (!ready) reject('render_unavailable');
  }

  async connect(j) {
    let info;
    try { info = await ensureBridge({preserveMinimized:true,attempts:1}); }
    catch (e) {
      if (['attachment_required','NATIVE_CALLBACK_PENDING'].includes(e.code)) reject('attachment_required');
      reject(e.code === 'unsupported_gemini_build' ? 'build_unsupported' : 'gemini_unavailable');
    }
    const h = info.health;
    if (h.pid !== info.pid || h.bridgeVersion !== 4 || h.appVersion !== SUPPORTED_GEMINI.version ||
        h.electron !== SUPPORTED_GEMINI.electron) reject('build_unsupported');
    const pages = h.contents.filter(c => c.eligible && /^https:\/\/gemini\.google\.com\/(?:app(?:\/|$)|image$|music$)/.test(c.url));
    if (pages.length !== 1) reject('ui_changed');
    this.connection = readConnection(info.pid);
    this.webContentsId = pages[0].id;
    await this.render(j);
    await this.checkFrames();
    const installed = JSON.parse(await this.evaluate(helper));
    if (!installed.ok) reject('ui_changed');
    if (!installed.existing) await sleep(5100);
  }

  evaluate(expression) {
    return evaluateInGemini(this.connection, expression,{webContentsId:this.webContentsId,timeoutMs:60000});
  }

  async invoke(method,j) {
    if (this.lease && Date.now() >= this.renewAt) await this.render(j);
    const result = await this.evaluate('(async()=>{try{return {value:await ' + facade + '.' + method +
      '(' + JSON.stringify(input(j)) + ')}}catch(e){return {code:e.code||"ui_changed"}}})()');
    if (result.code) reject(['busy_or_draft','conversation_mismatch','quota_or_auth'].includes(result.code) ? result.code : 'ui_changed');
    return result.value;
  }

  async prepare(j) {
    if (j.kind !== 'text') await checkMediaTools().catch(() => reject('media_tools_missing'));
    await this.connect(j);
    if (j.remote) await this.restore(j,j.turn-1);
    await this.invoke('prepare',j);
  }

  async restore(j,expected) {
    if (j.remote) {
      const current = await this.evaluate('location.pathname');
      if (current !== '/app/' + j.remote) {
        if (current !== '/app') reject('conversation_mismatch');
        await this.invoke('checkIdle',j);
        await this.evaluate('(()=>{'+facade+'.checkIdle();if(location.pathname==="/app")location.assign('+JSON.stringify('/app/'+j.remote)+')})()');
        for (let i=0;i<30;i++) {
          await sleep(500);
          const ready = await this.evaluate('location.pathname === ' + JSON.stringify('/app/' + j.remote) +
            ' && document.querySelectorAll("user-query").length === ' + expected).catch(() => false);
          if (ready) break;
        }
        await this.checkFrames();
        await this.evaluate(helper);
        await sleep(5100);
      }
    }
  }

  async submit(j) {
    const id = await this.invoke('dispatch',j);
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(id)) reject('conversation_mismatch');
    return id;
  }

  async wait(j) {
    if (!this.connection) {
      await this.connect(j);
      await this.restore(j,j.turn);
    }
    let previous, reconnected = false;
    const deadline = Date.now() + 15 * 60000;
    while (!this.stopped && Date.now() < deadline) {
      let result;
      try { result = await this.invoke('inspectTurn',j); }
      catch (error) {
        if (reconnected || ['quota_or_auth','conversation_mismatch'].includes(error.code)) throw error;
        reconnected = true;
        await this.connect(j); // Never dispatch from recovery.
        await this.restore(j,j.turn);
        continue;
      }
      if (result && previous && result.answer === previous.answer) {
        if (typeof result.answer !== 'string' || result.answer.length > 200000) reject('ui_changed');
        return { remote:result.remote, turn:result.turn,
          answer:result.answer.replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.\w+|Bearer\s+\S+/gi,'[redacted]') };
      }
      previous = result;
      await sleep(2000);
    }
    reject('submission_unknown');
  }

  async download(j,file) {
    await this.render(j);
    await rpc(this.connection,'/v1/download',{body:{webContentsId:this.webContentsId,file,input:input(j)},timeoutMs:205000});
  }

  stop() { this.stopped = true; }
}
