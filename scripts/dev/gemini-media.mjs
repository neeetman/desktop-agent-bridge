// Experimental standalone stdio MCP. No imports from the running bridge.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';

const desktop=process.argv[2]==='--desktop';
const root = join(process.env.LOCALAPPDATA || tmpdir(), desktop?'DAB-Gemini-Windows':'DAB-Gemini-P0');
const home = 'https://gemini.google.com/app';
const role = (page, name, type='button') => page.getByRole(type, { name, exact:true });
const click = (page, name, type) => role(page,name,type).click();

export function probe(file, kind, format='mp3') {
  const info = JSON.parse(execFileSync('ffprobe', ['-v','error','-protocol_whitelist','file',
    '-show_entries','stream=codec_type,codec_name,width,height,channels,sample_rate:stream_disposition=attached_pic:format=duration,format_name',
    '-of','json',file], {timeout:15000, windowsHide:true}));
  const s = kind==='music'?info.streams.find(stream=>stream.codec_type==='audio'):info.streams[0];
  if (kind === 'music') {
    if (!s?.channels || !(+info.format.duration>0) || !(+s.sample_rate>0)) throw Error('invalid_audio');
    if(format==='mp4') {
      const video=info.streams.find(v=>v.codec_type==='video'&&!v.disposition?.attached_pic);
      if (!video?.width || !video.height || !info.format.format_name.split(',').includes('mp4')) throw Error('invalid_video');
      return {ext:'mp4',seconds:+info.format.duration,channels:s.channels,hz:+s.sample_rate,width:video.width,height:video.height};
    }
    if (s.codec_name !== 'mp3'||info.format.format_name!=='mp3') throw Error('invalid_audio');
    return {ext:'mp3',seconds:+info.format.duration,channels:s.channels,hz:+s.sample_rate};
  }
  const ext = ({mjpeg:'jpg',png:'png',webp:'webp'})[s?.codec_name];
  if (!ext || !s.width || !s.height || info.streams.length !== 1) throw Error('invalid_image');
  return {ext,width:s.width,height:s.height};
}

export function finishDesktop(base,{id,kind,format}) {
  const dir=join(base,'jobs',id);
  const part=join(dir,'download.part');
  const candidates=[part,...(kind==='image'?['jpg','webp','png']:[format]).map(ext=>join(dir,'result.'+ext))].filter(existsSync);
  if (candidates.length!==1) throw Error('ambiguous_download');
  const file=candidates[0];
  const meta=probe(file,kind,format);
  const path=join(dir,'result.'+meta.ext);
  if (file!==part && file!==path) throw Error('unexpected_format');
  const bytes=statSync(file).size;
  if (!bytes || bytes>256*1024*1024) throw Error('unexpected_size');
  const sha256=createHash('sha256').update(readFileSync(file)).digest('hex');
  if (file===part) renameSync(file,path);
  return {path,bytes,sha256,...meta};
}

export async function generate(page, kind, prompt, mark) {
  page.setDefaultTimeout(20000);
  await page.goto(home,{waitUntil:'domcontentloaded'});
  await click(page,'上传和工具');
  const label = kind === 'image' ? '图片' : '音乐';
  await click(page,'制作'+label,'menuitemcheckbox');
  await role(page,'取消选择“'+label+'”').waitFor();
  if (kind==='music') {
    await click(page,'时长');
    await click(page,'短版','menuitemradio');
    await click(page,'人声');
    await click(page,'纯音乐','menuitemradio');
    await role(page,'人声，纯音乐').waitFor();
    await role(page,'时长，短版').waitFor();
  }
  const box = role(page,'为 Gemini 输入提示','textbox');
  if (new URL(page.url()).pathname !== '/app' || (await box.textContent()).trim()) throw Error('draft');
  await box.fill(prompt);
  await role(page,'发送').waitFor();
  if (new URL(page.url()).origin !== new URL(home).origin) throw Error('origin');
  mark('submitting');
  await click(page,'发送');
  await page.getByRole('heading',{name:/^你说/}).waitFor();
  mark('submitted');
  if (kind === 'image') {
    const image = page.getByRole('img',{name:/AI 生成/});
    await image.waitFor({timeout:300000});
    await image.hover();
    // The sidebar also contains a button with this name.
    await image.locator('xpath=ancestor::*[.//button[@aria-label="更多选项"]][1]')
      .getByRole('button',{name:'更多选项',exact:true}).click();
  } else {
    await role(page,'下载').click({timeout:600000});
  }
  mark('downloading');
  const target = kind === 'image' ? role(page,'下载','menuitem') : page.getByText(/MP3/i);
  const [download] = await Promise.all([page.waitForEvent('download',{timeout:120000}),target.click()]);
  return download;
}

export async function job(base, {id,kind,prompt}, run, enqueue) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{7,63}$/.test(id)) throw Error('invalid_id');
  const dir = join(base,'jobs',id), state = join(dir,'state.json');
  if (!kind) return JSON.parse(readFileSync(state,'utf8'));
  if (!['image','music'].includes(kind) || typeof prompt !== 'string' || !prompt.trim() || prompt.length>8000) throw Error('invalid_input');
  mkdirSync(join(base,'jobs'),{recursive:true});
  const hash = createHash('sha256').update(JSON.stringify([kind,prompt])).digest('hex');
  try { mkdirSync(dir); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const old = JSON.parse(readFileSync(state,'utf8'));
    if (old.hash !== hash) throw Error('id_conflict');
    return old;
  }
  let phase;
  function mark(status,extra={}) {
    const record = {id,kind,hash,status,...extra};
    writeFileSync(state+'.tmp',JSON.stringify(record));
    renameSync(state+'.tmp',state);
    phase=status;
    return record;
  }
  async function execute() {
    mark('preparing');
    try {
      const file=join(dir,'download.part');
      await run(mark,file);
      const meta=probe(file,kind);
      const path=join(dir,'result.'+meta.ext);
      renameSync(file,path);
      return mark('completed',{path,bytes:statSync(path).size,...meta});
    } catch (err) {
      const status=phase==='preparing'?'not_submitted':err?.reason==='no_media'?'no_media':'unknown';
      return mark(status,{stage:phase,...(err?.reason?{reason:err.reason}:{})});
    }
  }
  if (!enqueue) return execute();
  const record=mark('queued');
  enqueue(execute);
  return record;
}

async function browserRun(args,mark,file) {
  if (!process.env.LOCALAPPDATA) throw Error('Windows profile required');
  if (args) {
    if (!existsSync(join(root,'profile','Default'))) throw Error('login_required');
    execFileSync('ffprobe',['-version'],{windowsHide:true,timeout:5000});
  }
  const {chromium}=createRequire(join(root,'package.json'))('playwright-core');
  const ctx=await chromium.launchPersistentContext(join(root,'profile'),{channel:'chrome',headless:false,acceptDownloads:true});
  try {
    const page=await ctx.newPage();
    if (!args) {
      await page.goto(home);
      await ctx.waitForEvent('close',{timeout:0});
      return;
    }
    const download=await generate(page,args.kind,args.prompt,mark);
    await download.saveAs(file);
  } finally { await ctx.close(); }
}

const script=fileURLToPath(new URL('./gemini-windows.ps1',import.meta.url));
const ps=['-NoProfile','-NonInteractive','-File',script];
const psHome=join(process.env.SystemRoot || 'C:\\Windows','System32','WindowsPowerShell','v1.0');
const shell=join(psHome,'powershell.exe');
const psOptions={windowsHide:true,env:{...process.env,PSModulePath:join(psHome,'Modules')}};
function desktopRun(args,mark) {
  execFileSync('ffprobe',['-version'],{windowsHide:true,timeout:5000});
  return new Promise((resolve,reject)=>{
    const proc=spawn(shell,[...ps,args.kind],{...psOptions,timeout:900000});
    let failure='';
    proc.on('error',reject);
    proc.stdin.on('error',reject);
    proc.stderr.on('data',data=>{if(failure.length<512) failure+=data.toString()});
    const lines=createInterface({input:proc.stdout});
    lines.on('line',line=>{
      const match=/^downloading ([0-9a-f]{64})$/.exec(line);
      if (!match&&!['submitting','submitted','downloading'].includes(line)) return;
      try {
        if (match) mark('downloading',{conversation:match[1]});
        else mark(line);
        if(line==='submitting') proc.stdin.end('ack\n');
      } catch(e) {proc.kill();reject(e)}
    });
    proc.once('close',code=>{
      if(code===0) return resolve();
      const reason=failure.match(/^([a-z]+(?:_[a-z]+)+)\s/mi)?.[1] || 'desktop_error';
      reject(Object.assign(Error(reason),{reason}));
    });
    proc.stdin.write(JSON.stringify(args)+'\n');
  });
}
const idField={type:'string',pattern:'^[a-z0-9][a-z0-9_-]{7,63}$'};
const tools=['image','music','job'].map(kind=>({
  name:'gemini_'+kind,
  description:kind==='job'?'Read a local job by id.':(desktop?'Uses the visible Gemini Windows app and subscription. ':kind==='music'?'Short instrumental via Gemini Web. ':'Image via Gemini Web. ')+'Submit once. Reuse the same unique id on timeout. Never resubmit an unknown job.',
  inputSchema:{type:'object',additionalProperties:false,properties:kind==='job'?{id:idField}:{id:idField,prompt:{type:'string',minLength:1,maxLength:8000}},required:kind==='job'?['id']:['id','prompt']}
}));
let jobs,logging=false;
const watchers=new Map();
const stop=new AbortController();
if(desktop) {
  for (const tool of tools.slice(0,2)) {
    tool.inputSchema.properties.parentId={...idField,description:'Continue the last completed same-kind job in the currently open chat. Use a new id.'};
  }
  tools.push({name:'gemini_status',description:'Read Gemini Windows availability without submitting.',inputSchema:{type:'object',properties:{},additionalProperties:false}});
  tools[1].inputSchema.properties.format={type:'string',enum:['mp3','mp4'],default:'mp3'};
  tools[2].inputSchema.properties.waitMs={type:'integer',minimum:0,maximum:30000};
  tools[2].description+=' Optionally wait up to 30000 ms for completion.';
}
function watch(id) {
  if (!logging || watchers.has(id)) return;
  const pending=jobs.wait(id,30*60*1000,stop.signal).then(data=>{
    if (logging&&!stop.signal.aborted&&['completed','unknown','no_media','not_submitted'].includes(data.status)) {
      console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/message',params:{level:'info',logger:'gemini-windows',data}}));
    }
  }).catch(()=>{}).finally(()=>watchers.delete(id));
  watchers.set(id,pending);
}
async function desktopRequest(args,params) {
  if (!jobs) {
    const {openQueue}=await import('./gemini-queue.mjs');
    jobs=openQueue(root,desktopRun,row=>finishDesktop(root,row));
  }
  const waitMs=params.waitMs??0;
  if (!Number.isInteger(waitMs)||waitMs<0||waitMs>30000) throw Error('invalid_input');
  const result=jobs.request({...args,format:params.format,parentId:params.parentId});
  if (args.kind && result.status==='queued') enqueue(()=>jobs.drain());
  if (args.kind && ['queued','preparing','submitting','submitted','downloading'].includes(result.status)) watch(args.id);
  return waitMs?jobs.wait(args.id,waitMs):result;
}
let queue=Promise.resolve();
function enqueue(execute) {
  queue=queue.then(execute).catch(()=>console.error('Job state unavailable. Check Gemini before retrying.'));
}
async function handle({method,params}) {
  if (method==='initialize') return {protocolVersion:params.protocolVersion,capabilities:desktop?{tools:{},logging:{}}:{tools:{}},serverInfo:{name:desktop?'gemini-windows':'gemini-web-p0',version:'0.2.0'}};
  if (desktop&&method==='logging/setLevel') {logging=['debug','info'].includes(params.level);return {}}
  if (method==='ping') return {};
  if (method==='tools/list') return {tools};
  if (method!=='tools/call'||!tools.some(t=>t.name===params.name)) throw Error('unsupported');
  const kind=params.name.slice(7);
  if(kind==='status') {
    try {
      const text=execFileSync(shell,[...ps,'status'],{...psOptions,encoding:'utf8',timeout:30000,stdio:'pipe'}).trim();
      return {content:[{type:'text',text}]};
    } catch {return {isError:true,content:[{type:'text',text:'Gemini window unavailable or incompatible'}]}}
  }
  const args={id:params.arguments.id,prompt:params.arguments.prompt,kind:kind==='job'?undefined:kind};
  const result=desktop?await desktopRequest(args,params.arguments):await job(root,args,(mark,file)=>browserRun(args,mark,file),enqueue);
  return {content:[{type:'text',text:JSON.stringify(result)}],isError:['unknown','not_submitted','no_media'].includes(result.status)};
}
if (import.meta.main) {
  if (process.argv[2]==='login') await browserRun();
  else {
    const input=createInterface({input:process.stdin});
    for await (const line of input) {
      let id=null;
      try {
        const request=JSON.parse(line);
        if (!Object.hasOwn(request,'id')) continue;
        id=request.id;
        console.log(JSON.stringify({jsonrpc:'2.0',id,result:await handle(request)}));
      } catch(e) {
        const message=['unsupported','invalid_id','invalid_input','invalid_parent','id_conflict','job_missing'].includes(e.message)?e.message:'request_failed';
        console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:message==='unsupported'?-32601:-32602,message}}));
      }
    }
    stop.abort();
    await queue;
    await Promise.all(watchers.values());
    jobs?.close();
  }
}
