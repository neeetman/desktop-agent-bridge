import crypto from 'node:crypto';
import { ALL_APPS } from './peer-catalog.mjs';

// messageId and/or messageIds, deduplicated; at least one is required.
function idList(args) {
  const ids = [...new Set([args.messageId, ...(Array.isArray(args.messageIds) ? args.messageIds : [])].filter(id => typeof id === 'string' && id))];
  if (!ids.length) throw Object.assign(new Error('messageId or messageIds is required'), { status: 400, code: 'BAD_REQUEST' });
  return ids;
}
export function sameAppHint(app) {
  if (app === 'antigravity') return 'use native send_message for same-project/subagents, ConversationService + "$ANTIGRAVITY_AGENTAPI_EXE agentapi send-message <id> -- <msg>" for cross-project local chats, or agy-lan-bridge for remote LAN peers';
  if (app === 'claude') return 'use Claude native SendMessage / ListAgents / start_session';
  if (app === 'codex') return 'use Codex native session messaging';
  return `use ${app}'s native session messaging`;
}

function sameAppError(app, tool) {
  return Object.assign(
    new Error(`Same-app ${tool} (${app} to ${app}) is rejected: desktop-bridge is cross-app only; ${sameAppHint(app)}`),
    { status: 400, code: 'SAME_APP_FORBIDDEN', dispatchNotStarted: true, dispatchStage: 'notStarted' },
  );
}

export async function callPeerTool(name, args, { request, self, identity, callerApp }) {
  if (name.startsWith('gemini_') && callerApp !== 'deepseek') return request('/v1/gemini',{name,args});
  const knownCaller = ALL_APPS.includes(callerApp) ? callerApp : null;
  switch (name) {
    case 'bridge_self': return identity(args);
    case 'bridge_nodes': return request('/v1/relay/nodes', {});
    case 'bridge_list_threads': {
      if (knownCaller && args.app === knownCaller && !args.node) throw sameAppError(knownCaller, 'bridge_list_threads');
      if (args.node) return request('/v1/relay/threads', { node: args.node, app: args.app && args.app !== 'all' ? args.app : undefined, q: args.q, limit: args.limit });
      const query = new URLSearchParams(Object.entries(args).filter(([k, v]) => k !== 'app' && k !== 'node' && v !== undefined));
      const apps = args.app && args.app !== 'all' ? [args.app] : ALL_APPS.filter(app => app !== knownCaller);
      const results = await Promise.allSettled(apps.map(async app => ({ app, ...await request('/v1/native', { app, route: `/v1/threads?${query}` }) })));
      return { results: results.map((r, i) => r.status === 'fulfilled' ? r.value : { app: apps[i], error: r.reason.message }) };
    }
    case 'bridge_read_thread': {
      if (knownCaller && args.toApp === knownCaller && !args.toNode) throw sameAppError(knownCaller, 'bridge_read_thread');
      if (args.toNode) return request('/v1/relay/thread', { node: args.toNode, app: args.toApp, threadId: args.toThreadId, turnLimit: args.turnLimit });
      return request('/v1/native', { app: args.toApp, route: `/v1/threads/${encodeURIComponent(args.toThreadId)}` });
    }
    case 'bridge_settings':return request('/v1/native',{app:args.toApp,route:`/v1/threads/${encodeURIComponent(args.toThreadId)}/settings`});
    case 'bridge_task':return request('/v1/native',{app:args.app,route:`/v1/tasks/${encodeURIComponent(args.taskId)}`});
    case 'bridge_set_permissions':return request('/v1/set-permissions',{from:await self(args),app:args.toApp,threadId:args.toThreadId,input:Object.fromEntries(['sandboxMode','approvalPolicy','writableRoots'].filter(key=>args[key]!==undefined).map(key=>[key,args[key]]))});
    case 'bridge_projects':case 'bridge_models':case 'bridge_capabilities':return request('/v1/native',{app:args.app??'codex',route:`/v1/${name.slice('bridge_'.length)}`});
    case 'bridge_health':return request('/v1/health',{app:args.app??'all',subscribe:args.subscribe,...args.subscribe!==undefined?{from:await self(args)}:{}});
    case 'bridge_ack':{
      const ids=idList(args);
      return request('/v1/ack',{from:await self(args),...(ids.length>1?{messageIds:ids}:{messageId:ids[0]})});
    }
    case 'bridge_create_task':{
      if (knownCaller && args.toApp === knownCaller) throw sameAppError(knownCaller, 'bridge_create_task');
      const input=Object.fromEntries(['prompt','title','projectId','cwd','projectless','archiveWhenDone','model','effort','taskVersion','writableRoots','sandboxMode','approvalPolicy'].filter(key=>args[key]!==undefined).map(key=>[key,args[key]]));
      return request('/v1/create-task',{from:await self(args),app:args.toApp,input,idempotencyKey:args.idempotencyKey});
    }
    case 'bridge_send': {
      if (knownCaller && args.toApp === knownCaller && !args.toNode) throw sameAppError(knownCaller, 'bridge_send');
      const from = await self(args);
      const messageId = args.messageId ?? crypto.randomUUID();
      try {
        return await request('/v1/send', {from, to:{app:args.toApp,threadId:args.toThreadId,...(args.toNode?{node:args.toNode}:{})},
          text:args.text, expectReply:args.expectReply, messageId, taskVersion:args.taskVersion});
      } catch(error) {
        if (error.status || !(['TimeoutError','AbortError'].includes(error.name) ||
            error.code === 23 || (error instanceof TypeError && /fetch failed/i.test(error.message)))) throw error;
        throw Object.assign(new Error(`Router acceptance unconfirmed. In this chat query bridge_message with messageId=${messageId}. Reuse this ID and identical input if retrying.`),
          {code:'SEND_RECEIPT_UNCONFIRMED', lookupMessageId:messageId});
      }
    }
    case 'bridge_outbox': return request('/v1/outbox', {from:await self(args), after:args.after, limit:args.limit, stage:args.stage});
    case 'bridge_reply': {
      const ids = idList(args);
      const { message } = await request('/v1/message', { id: ids[0] });
      return request('/v1/reply', { from: await self(args, message), ...(ids.length > 1 ? { messageIds: ids } : { messageId: ids[0] }), text: args.text });
    }
    case 'bridge_receive': return request('/v1/receive', { who: await self(args), after: args.after,includeArchived:args.includeArchived,summaryOnly:args.summaryOnly });
    case 'bridge_archive_messages':return request('/v1/archive-messages',{from:await self(args),messageIds:args.messageIds,reason:args.reason});
    case 'bridge_request_decision': {
      if (knownCaller && args.toApp === knownCaller) throw sameAppError(knownCaller, 'bridge_request_decision');
      return request('/v1/request-decision', { from: await self(args), to: { app: args.toApp, threadId: args.toThreadId }, question: args.question, options: args.options, recommendation: args.recommendation, context: args.context, messageId: args.messageId ?? crypto.randomUUID() });
    }
    case 'bridge_answer_decision': {
      // The original request provides the authenticated routing identity when the SDK omits call metadata.
      const from = await self(args); return request('/v1/answer-decision', { from, decisionId: args.decisionId, answer: args.answer, decline: args.decline, context: args.context });
    }
    case 'bridge_withdraw_decision': return request('/v1/withdraw-decision', { from: await self(args), decisionId: args.decisionId, reason: args.reason });
    case 'bridge_decisions': return request('/v1/decisions', { who: await self(args), status: args.status ?? 'pending' });
    case 'bridge_message': return request('/v1/message', { id: args.messageId, from:await self(args) });
    default: throw new Error('Unknown desktop-bridge tool');
  }
}
