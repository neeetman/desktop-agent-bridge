import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pageLimit = 48;
const responseSizes = new WeakMap();
export function noteHistorySize(page,bytes) {
  if(page && typeof page==='object' && bytes>0)responseSizes.set(page,bytes);
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const incomplete = () => Object.assign(new Error('Claude history is incomplete; retry the read later'), {
  code:'CLAUDE_HISTORY_INCOMPLETE', status:502,
});

export function startsTurn(row) {
  if (row.type !== 'user' || row.isMeta || row.isCompactSummary || row.isSidechain) return false;
  const content = row.message?.content;
  if (Array.isArray(content) && content.some(item=>item.type==='tool_result')) return false;
  const text = typeof content === 'string' ? content : Array.isArray(content)
    ? content.filter(x=>x.type==='text').map(x=>x.text).join('\n') : '';
  return !!text && !/^\s*<(?:command-name|local-command-(?:stdout|stderr|caveat))>/.test(text);
}

const assistantText = row => Array.isArray(row.message?.content)
  ? row.message.content.filter(item=>item.type==='text').map(item=>item.text).join('\n') : '';

// Retain only the fields used by claudeTurns. In particular never retain tool
// outputs, images or historical user prompts as we walk backwards.
function project(row) {
  if(row.isSidechain)return;
  const {type,uuid,timestamp} = row;
  if (startsTurn(row)) {
    if(typeof uuid!=='string'||!uuid)throw incomplete();
    return {type,uuid,timestamp,message:{content:'user'}};
  }
  if (type === 'result') return {type,uuid,timestamp,result:row.result,is_error:row.is_error,subtype:row.subtype,errors:row.errors};
  if (type !== 'assistant') return;
  const text = assistantText(row);
  if (text) return {type,uuid,timestamp,message:{stop_reason:row.message.stop_reason,content:[{type:'text',text}]}};
}

// When a row was written and, for an input the bridge sent, its message IDs. The header has to open
// the input (or Claude's cross-session card around it): one quoted in a chat, or printed by a tool,
// says nothing about delivery.
export function deliveryMark(row) {
  const mark={type:row.type,uuid:row.uuid,timestamp:row.timestamp,ids:[]};
  if(row.type!=='user'||row.isSidechain||row.isCompactSummary)return mark;
  const content=row.message?.content;
  if(Array.isArray(content)&&content.some(item=>item?.type==='tool_result'))return mark;
  for(const text of typeof content==='string'?[content]:Array.isArray(content)?content.filter(item=>item?.type==='text').map(item=>item.text):[]) {
    const match=/^\s*(?:<cross-session-message\b[^>]*>\s*)?\[bridge (\{.*\})\][ \t]*(?:\r?\n|$)/.exec(text);
    if(!match)continue;
    try {
      const header=JSON.parse(match[1]);
      mark.ids.push(...[header.messageId,...(Array.isArray(header.messageIds)?header.messageIds:[])].filter(id=>typeof id==='string'));
    } catch {}
  }
  return mark;
}

export class ClaudeHistory {
  widths = new Map();
  // Only a page size is remembered. Each call still reads fresh native data.
  async *pages(native,threadId,{tail=false,short=false,keep=project}={}) {
    const hint=this.widths.get(threadId);
    let width=Math.min(short?12:32,hint?.until>Date.now()?hint.width:Infinity);
    let cursor='', remaining=tail?200:8000, inclusive=false, yielded=false;
    const seen=new Set();
    for(let call=0;call<pageLimit;call++) {
      let page;
      const minimum=cursor&&inclusive?2:1;
      const size=Math.max(minimum,Math.min(remaining,width));
      try {
        page=tail&&!cursor ? await native.request('getTranscriptTail',[threadId,size])
          : await native.request('getTranscriptPage',[threadId,cursor,size]);
      } catch(error) {
        if (error.status!==502 || error.message!=='Lifecycle response too large' || size<=minimum) throw error;
        width=Math.max(1,Math.floor(size/2));
        this.widths.delete(threadId);
        if(this.widths.size>=128)this.widths.delete(this.widths.keys().next().value);
        this.widths.set(threadId,{width,until:Date.now()+300000});
        continue; // same cursor, only for this specific failed read
      }
      if(!Array.isArray(page?.messages)||page.found===false)throw incomplete();
      let rows=page.messages;
      // Some native builds include the boundary row on the next page.
      if(cursor && rows.at(-1)?.uuid===cursor){
        inclusive=true;
        rows=rows.slice(0,-1);
        if(!rows.length&&size===1&&page.hasMore)continue;
      }
      const trimmed=rows.length>remaining;
      if(trimmed)rows=rows.slice(-remaining);
      if(!rows.length && (cursor||page.hasMore))throw incomplete();
      const next=rows[0]?.uuid;
      const compact=[];
      // A transcript can hold the very same row twice, so a repeat is not proof of
      // a broken read: keep the first copy and drop the rest. A page with more behind
      // it and no row we have not already seen means the cursor stopped advancing.
      let fresh=false;
      for(const row of rows) {
        if(row.uuid) {
          if(seen.has(row.uuid))continue;
          seen.add(row.uuid);
          fresh=true;
        }
        const item=keep(row);
        if(item)compact.push(item);
      }
      if(!fresh && page.hasMore)throw incomplete();
      remaining-=rows.length;
      const more=trimmed||!!page.hasMore;
      yielded=true;
      yield {rows:compact,more};
      if(!more||remaining<=0||short)return;
      if(!next||next===cursor)throw incomplete();
      cursor=next;
      // An oversized tool output can be followed by many small rows. Grow
      // again for earlier pages, keeping the safe hint for the next poll.
      const bytes=responseSizes.get(page);
      if(bytes && bytes<512*1024)width=Math.min(200,width*2);
    }
    // A very long chat can outlast the call budget. The pages read were sound and
    // the last one reported more, so stop short rather than call the history
    // broken. Having read nothing at all is still a failed read.
    if(!yielded)throw incomplete();
  }
}

async function* localRows(file) {
  const input=fs.createReadStream(file);
  let parts=[],size=0;
  for await(const chunk of input) {
    let start=0;
    while(start<chunk.length) {
      const newline=chunk.indexOf(10,start);
      const part=chunk.subarray(start,newline<0?chunk.length:newline);
      size+=part.length;
      if(size>8*1024*1024)throw incomplete();
      parts.push(part);
      if(newline<0)break;
      if(size)yield JSON.parse(parts.length===1?part:Buffer.concat(parts,size));
      parts=[];size=0;start=newline+1;
    }
  }
  if(size)yield JSON.parse(Buffer.concat(parts,size));
}

// The desktop can hide everything before a context compaction. A completed
// archived chat can then have an end_turn but no visible user row. Use the
// local CLI record ONLY to verify ancestry of that native final message.
// Neither the presence of a file nor idle/archived state proves completion.
export async function archivedTurn(session,turnId,anchor,{projects=path.join(os.homedir(),'.claude','projects')}={}) {
  const cli=session.cliSessionId;
  if(!session.isArchived||session.turnRunning||session.isRunning||!uuid.test(cli)||!uuid.test(turnId)||
     !uuid.test(anchor?.uuid)||anchor.type!=='assistant'||anchor.message?.stop_reason!=='end_turn'||
     !anchor.timestamp||!assistantText(anchor))return null;
  const cwd=session.originCwd || session.cwd;
  if(typeof cwd!=='string'||!path.isAbsolute(cwd))return null;
  const directory=path.join(projects,cwd.replace(/[^A-Za-z0-9]/g,'-'));
  const file=path.join(directory,cli+'.jsonl');
  try {
    const stat=await fs.promises.lstat(file,{bigint:true});
    if(!stat.isFile()||stat.size>128n*1024n*1024n ||
       !(await fs.promises.realpath(file)).startsWith(await fs.promises.realpath(projects)+path.sep))return null;
    const links=new Map();
    let verified=false;
    for await(const row of localRows(file)) {
      if(row.sessionId!==cli||row.isSidechain)continue;
      if(verified && (row.type==='result'||startsTurn(row)||row.type==='assistant'))return null;
      if(!row.uuid)continue;
      if(links.has(row.uuid)||links.size>=100000)return null;
      const boundary=row.type==='system'&&row.subtype==='compact_boundary';
      links.set(row.uuid,{parent:row.parentUuid??(boundary?row.logicalParentUuid:null),
        user:startsTurn(row),boundary,terminal:row.type==='result'||row.message?.stop_reason==='end_turn'});
      if(row.uuid===anchor.uuid)verified=row.type==='assistant'&&row.message?.stop_reason==='end_turn'&&
        row.timestamp===anchor.timestamp&&assistantText(row)===assistantText(anchor);
    }
    const end=await fs.promises.stat(file,{bigint:true});
    if(!verified||end.ino!==stat.ino||end.size!==stat.size||end.mtimeNs!==stat.mtimeNs)return null;
    let compacted=false;
    const seen=new Set();
    for(let id=links.get(anchor.uuid)?.parent;id&&!seen.has(id);) {
      seen.add(id);
      const node=links.get(id);
      if(!node||node.terminal)return null;
      if(node.user) {
        if(id!==turnId||!compacted)return null;
        return {id,status:'completed',completedAt:anchor.timestamp,completionEvidence:'native-final-after-compaction',
          items:[{type:'agentMessage',id:anchor.uuid,text:assistantText(anchor),phase:'final_answer'}]};
      }
      compacted ||= node.boundary;
      id=node.parent;
    }
  } catch { /* Missing, unavailable or malformed local history is not evidence. */ }
  return null;
}
