// Read-only probe for docs/research/native-messaging.md.
//
// Reads the installed Claude, Codex and Antigravity bundles in memory and reports
// whether the native presentation contracts described in that study are still
// present: Claude's peer-message origin and envelope, its renderer cards, the
// renderer IPC parameters, Codex's thread item fields and Antigravity's
// send-message usage. It writes nothing, starts no application, opens no pipe and
// prints only markers and parsed field names, never application source.
//
//   node scripts/dev/probe-native-messaging.mjs [--claude <app dir>] [--codex <app dir>]
//        [--antigravity <install dir>] [--hash] [--json]
//
// <app dir> is the folder that holds resources/app.asar. Without options the
// installed MSIX packages and %LOCALAPPDATA%\Programs\antigravity are used.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';

const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const flag = name => args.includes(name);

function appxLocation(pattern) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-AppxPackage -Name '${pattern}' | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation`],
    {encoding: 'utf8', timeout: 20000, windowsHide: true}).trim();
    return out ? path.join(out, 'app') : undefined;
  } catch { return undefined; }
}

// ASAR: 16-byte pickle prefix, JSON header, then file bodies at base + offset.
function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const length = head.readUInt32LE(12), base = 8 + head.readUInt32LE(4);
  if (!length || length > 64 * 1024 * 1024) { fs.closeSync(fd); throw Error(`Unsupported ASAR header: ${file}`); }
  const header = Buffer.alloc(length);
  fs.readSync(fd, header, 0, length, 16);
  const entries = [];
  (function walk(node, prefix) {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.files) walk(entry, rel);
      else if (entry.offset !== undefined && !entry.unpacked) entries.push({rel, offset: Number(entry.offset), size: entry.size});
    }
  })(JSON.parse(header.toString('utf8')), '');
  return {
    entries,
    read(entry) { const b = Buffer.alloc(entry.size); fs.readSync(fd, b, 0, entry.size, base + entry.offset); return b.toString('utf8'); },
    close() { fs.closeSync(fd); },
  };
}

// Yields [relative path, text] for script files under a prefix that contain any needle.
function* scan(asar, prefix, needles) {
  for (const entry of asar.entries) {
    if (!entry.rel.startsWith(prefix) || !/\.(?:js|cjs|mjs|json)$/.test(entry.rel) || entry.size > 64 * 1024 * 1024) continue;
    const text = asar.read(entry);
    if (needles.some(n => text.includes(n))) yield [entry.rel, text];
  }
}

function sha256(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r'), chunk = Buffer.alloc(8 * 1024 * 1024);
  try { for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) hash.update(chunk.subarray(0, n)); }
  finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

// Parses `["name",[["param",validator],...]` out of a minified IPC schema, starting
// at the named interface (several interfaces declare a method of the same name).
function ipcParams(text, iface, method) {
  const start = text.indexOf(`"${iface}",`);
  const at = start < 0 ? -1 : text.indexOf(`["${method}",[[`, start);
  if (at < 0) return null;
  const params = [];
  let depth = 0, i = at + method.length + 4;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '[') { depth++; const m = /^\["([\w$]+)",/.exec(text.slice(i, i + 80)); if (depth === 2 && m) params.push(m[1]); }
    else if (c === ']') { if (--depth < 0) break; }
  }
  return params;
}

function probeClaude(appDir, hash) {
  const resources = path.join(appDir, 'resources');
  const report = {app: 'claude', appDir, findings: {}};
  const main = path.join(resources, 'app.asar'), ion = path.join(resources, 'ion-dist.asar');
  if (!fs.existsSync(main)) return {...report, error: 'resources/app.asar not found'};
  const f = report.findings;
  const mainAsar = openAsar(main);
  try {
    const pkg = mainAsar.entries.find(e => e.rel === 'package.json');
    report.version = pkg ? JSON.parse(mainAsar.read(pkg)).version : null;
    if (hash) report.asarSha256 = sha256(main);
    for (const [rel, text] of scan(mainAsar, '.vite/build/', ['"LocalSessions"', 'sendPeerMessage', 'from-name=', 'claudeCodeSessionManager', '--channels', 'crossSessionInbound', 'turnWrapUp', 'getPendingRequestsForSession'])) {
      // Waiting-for-a-person state (section 7 of the study).
      if (/pendingToolPermissions:this\.deps\.permissionBrokerGetPendingRequestsForSession\(/.test(text) && /postTurnSummary:\w+\.p\(\w+\)/.test(text)) f.sessionListCarriesWaitState = rel;
      if (/answerBox:\w+\.answerBox,answerBoxPending:/.test(text)) f.sessionCarriesAnswerBox = rel;
      if (/status_category:\w+\?"failed":\w+\.needsUser===void 0\?/.test(text)) f.summaryMergesWrapUp = rel;
      if (/getPendingRequestsForSession\(\w+\)\{/.test(text)) f.permissionRequestFields = [...new Set([...(/requestOf\(\w+,\w+,\w+\)\{[\s\S]{0,1600}/.exec(text)?.[0] ?? '').matchAll(/[{,](requestId|sessionId|toolName|input|title|description|outOfTurn|blockedPath|decisionReason):/g)].map(m => m[1]))];
      const params = text.includes('"LocalSessions"') && ipcParams(text, 'LocalSessions', 'sendMessage');
      if (params) { f.rendererSendMessageParams = params; f.rendererSendMessageAcceptsOrigin = params.includes('origin'); f.ipcSchemaFile = rel; }
      if (/async sendPeerMessage\(\w+,\w+,\w+\)\{let\{origin:\w+,messageId:\w+\}=\w+/.test(text)) f.peerDeliveryClassFile = rel;
      if (/sendPeerMessage\(\.\.\.\w+\)\{return this\.peerMessageDelivery\.sendPeerMessage/.test(text)) f.managerSendPeerMessage = rel;
      if (/\{origin:\w+\.Sc\(\w+,\w+\.origin\)\}/.test(text) || /\.\.\.\w+\?\.origin&&\{origin:/.test(text)) f.cliInputCarriesOrigin = rel;
      if (/\{messageId:\w+,toolUseId:[^}]*origin:\{kind:"peer",from:\w+\.sessionId,name:\w+\(\w+\),body:\w+/.test(text)) f.peerOriginFields = ['kind', 'from', 'name', 'body', 'fromMode?'];
      if (/` from-name="\$\{\w+\}"`/.test(text) && /`<\$\{\w+\.n\} from="\$\{\w+\}"\$\{\w+\}>/.test(text)) f.envelopeBuilderFile = rel;
      if (text.includes('exports.claudeCodeSessionManager')) f.sessionModule = '.vite/build/' + path.posix.basename(rel);
      if (text.includes('$("--channels",')) f.channelsFlagSupported = true;
      if (/[^a-zA-Z.]channels:\[/.test(text)) f.channelsOptionSet = true;
      const inbound = /\{path:\["crossSessionInbound"\],restrictive:\[([^\]]*)\]\}/.exec(text);
      if (inbound) f.crossSessionInboundRestrictive = JSON.parse(`[${inbound[1]}]`);
    }
    f.channelsOptionSet ??= false;
  } finally { mainAsar.close(); }

  if (fs.existsSync(ion)) {
    const renderer = openAsar(ion);
    try {
      for (const [rel, text] of scan(renderer, '', ['cross-session-message', 'hostInjected', 'ybejpHsVfd', 'case"ccd_session"', 'requires_action', 'mcp__ccd_turn__wrap_up'])) {
        if (/function \w+\(e\)\{return \w+\(e\)\?"requires_action":e\.isRunning\|\|e\.starting/.test(text)) f.rendererWaitStateFromPendingPermissions = rel;
        const prompts = /=\["pendingRefusalFallbackPrompt"[^\]]*\]/.exec(text);
        if (prompts) f.otherPendingPrompts = JSON.parse(prompts[0].slice(1));
        if (/e\.actions\?\?e\.next_actions/.test(text) && text.includes('"mcp__ccd_turn__wrap_up"')) f.replyButtonsFromWrapUpInput = rel;
        const from = text.indexOf('"cross-session-message":new Map([');
        const to = from < 0 ? -1 : text.indexOf('"teammate-message":new Map(', from);
        if (to > from) f.envelopeAttributes = [...text.slice(from, to).matchAll(/\["([\w-]+)",/g)].map(m => m[1]);
        if (/=\["cross-session-message","teammate-message","agent-message"\]/.test(text)) f.envelopeTags = ['cross-session-message', 'teammate-message', 'agent-message'];
        if (/case"peer":\{[^}]*hostInjected/.test(text)) { f.rendererReadsRowOrigin = rel; f.rendererStampsNamedPeer = /stamped:!0/.test(text); }
        if (text.includes('"ybejpHsVfd"') && text.includes('Received message from')) f.receivedFromLabel = rel;
        if (text.includes('case"ccd_session":')) f.hostToolCardServers = [...new Set([...text.matchAll(/case"(ccd_\w+|terminal|scheduled-tasks)":/g)].map(m => m[1]))];
      }
    } finally { renderer.close(); }
  } else f.renderer = 'resources/ion-dist.asar not found';

  report.supportsNativePeerCard = Boolean(f.managerSendPeerMessage && f.cliInputCarriesOrigin && f.rendererReadsRowOrigin);
  return report;
}

function probeCodex(appDir) {
  const report = {app: 'codex', appDir, findings: {}};
  const web = path.join(appDir, 'resources', 'webview.asar');
  if (!fs.existsSync(web)) return {...report, error: 'resources/webview.asar not found'};
  const asar = openAsar(web), f = report.findings;
  try {
    for (const [, text] of scan(asar, '', ['case"userMessage":return{', 'collabAgentToolCall'])) {
      const user = /case"userMessage":return\{([^}]*)\}/.exec(text);
      if (user && !f.userMessageFields) f.userMessageFields = [...user[1].matchAll(/(\w+):/g)].map(m => m[1]);
      const collab = /case"collabAgentToolCall":\{let \w+=[^;]*;return\{([^}]*)\}/.exec(text);
      if (collab && !f.collabAgentToolCallFields) f.collabAgentToolCallFields = [...collab[1].matchAll(/(\w+):/g)].map(m => m[1]);
      if (/case"subAgentActivity":return\{/.test(text)) f.subAgentActivityItem = true;
    }
  } finally { asar.close(); }
  report.inboundSourceField = Boolean(f.userMessageFields?.some(name => /source|sender|from|origin/i.test(name)));
  return report;
}

function probeAntigravity(dir) {
  const report = {app: 'antigravity', dir, findings: {}};
  const ls = path.join(dir, 'resources', 'bin', 'language_server.exe');
  if (!fs.existsSync(ls)) return {...report, error: 'resources/bin/language_server.exe not found'};
  const text = fs.readFileSync(ls).toString('latin1');
  const usage = /\[--title=<title>\] \[--as-user.{0,100}?<recipient_id> <content>/.exec(text);
  report.findings.sendMessageUsage = usage ? usage[0] : null;
  report.findings.titleExcludesAsUser = text.includes('--title cannot be used with --as-user');
  return report;
}

const reports = [];
const claude = option('--claude') ?? appxLocation('Claude');
reports.push(claude ? probeClaude(claude, flag('--hash')) : {app: 'claude', error: 'not installed (pass --claude)'});
const codex = option('--codex') ?? appxLocation('OpenAI.Codex');
reports.push(codex ? probeCodex(codex) : {app: 'codex', error: 'not installed (pass --codex)'});
const antigravity = option('--antigravity') ?? (process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity'));
reports.push(antigravity ? probeAntigravity(antigravity) : {app: 'antigravity', error: 'not found (pass --antigravity)'});

if (flag('--json')) console.log(JSON.stringify(reports, null, 2));
else for (const r of reports) {
  console.log(`\n== ${r.app}${r.version ? ' ' + r.version : ''}${r.error ? ': ' + r.error : ''}`);
  for (const [k, v] of Object.entries(r)) if (!['app', 'findings', 'version', 'error'].includes(k)) console.log(`  ${k}: ${JSON.stringify(v)}`);
  for (const [k, v] of Object.entries(r.findings ?? {})) console.log(`  ${k}: ${JSON.stringify(v)}`);
}
