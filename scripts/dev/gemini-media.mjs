// Experimental standalone stdio MCP. No imports from the running bridge.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';

const root = join(process.env.LOCALAPPDATA || tmpdir(), 'DAB-Gemini-P0');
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

function finishDownload(base,{id,kind,format='mp3'}) {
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
      return mark('completed',finishDownload(base,{id,kind}));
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

const idField={type:'string',pattern:'^[a-z0-9][a-z0-9_-]{7,63}$'};
const tools=['image','music','job'].map(kind=>({
  name:'gemini_'+kind,
  description:kind==='job'?'Read a local job by id.':(kind==='music'?'Short instrumental via Gemini Web. ':'Image via Gemini Web. ')+'Submit once. Reuse the same unique id on timeout. Never resubmit an unknown job.',
  inputSchema:{type:'object',additionalProperties:false,properties:kind==='job'?{id:idField}:{id:idField,prompt:{type:'string',minLength:1,maxLength:8000}},required:kind==='job'?['id']:['id','prompt']}
}));
let queue=Promise.resolve();
function enqueue(execute) {
  queue=queue.then(execute).catch(()=>console.error('Job state unavailable. Check Gemini before retrying.'));
}
async function handle({method,params}) {
  if (method==='initialize') return {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'gemini-web-p0',version:'0.2.0'}};
  if (method==='ping') return {};
  if (method==='tools/list') return {tools};
  if (method!=='tools/call'||!tools.some(t=>t.name===params.name)) throw Error('unsupported');
  const kind=params.name.slice(7);
  const args={id:params.arguments.id,prompt:params.arguments.prompt,kind:kind==='job'?undefined:kind};
  const result=await job(root,args,(mark,file)=>browserRun(args,mark,file),enqueue);
  return {content:[{type:'text',text:JSON.stringify(result)}],isError:['unknown','not_submitted','no_media'].includes(result.status)};
}
if (import.meta.main) {
  if (process.argv[2]==='login') await browserRun();
  else if (process.argv.length>2) {
    console.error('Usage: node gemini-media.mjs [login]');
    process.exitCode=2;
  } else {
    const input=createInterface({input:process.stdin});
    for await (const line of input) {
      let id=null;
      try {
        const request=JSON.parse(line);
        if (!Object.hasOwn(request,'id')) continue;
        id=request.id;
        console.log(JSON.stringify({jsonrpc:'2.0',id,result:await handle(request)}));
      } catch(e) {
        const message=['unsupported','invalid_id','invalid_input','id_conflict'].includes(e.message)?e.message:'request_failed';
        console.log(JSON.stringify({jsonrpc:'2.0',id,error:{code:message==='unsupported'?-32601:-32602,message}}));
      }
    }
    await queue;
  }
}
