#!/usr/bin/env node
// ACP wire probe for `agy acp`. Records every JSON-RPC frame in both
// directions as NDJSON. Usage: node probe.mjs <scenario> <out.ndjson>
// Runs the unmodified user-installed `agy` with documented flags only.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [scenario = 'handshake', outFile = 'out.ndjson'] = process.argv.slice(2);
const workspace = process.env.PROBE_CWD || fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-probe-'));
const extraArgs = (process.env.PROBE_AGY_ARGS || '').split(' ').filter(Boolean);
const permissionPolicy = process.env.PROBE_PERMISSION || 'allow'; // allow | reject | hold
const out = fs.createWriteStream(outFile);
const t0 = Date.now();
const BUILTIN_COMMANDS = new Set([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
]);
const HOME_DIR = os.homedir();
const TMP_DIR = os.tmpdir().replace(/\/+$/, '');
const REAL_TMP_DIR = (() => {
  try { return fs.realpathSync(TMP_DIR).replace(/\/+$/, ''); } catch { return TMP_DIR; }
})();
const probeSessionIds = new Set();

function redactString(value) {
  let outStr = value;
  for (const tmpRoot of new Set([REAL_TMP_DIR, TMP_DIR])) {
    if (tmpRoot && tmpRoot !== '/tmp') {
      outStr = outStr.split(tmpRoot + '/').join('/tmp/');
      outStr = outStr.split(tmpRoot).join('/tmp');
    }
  }
  outStr = outStr.replace(/\/private\/var\/folders\/[^/\s"'`]+\/[^/\s"'`]+\/T\//g, '/tmp/');
  outStr = outStr.replace(/\/var\/folders\/[^/\s"'`]+\/[^/\s"'`]+\/T\//g, '/tmp/');
  if (HOME_DIR && HOME_DIR !== '/Users/USER') {
    outStr = outStr.split(HOME_DIR).join('/Users/USER');
  }
  return outStr;
}

function redactStringsDeep(node) {
  if (typeof node === 'string') return redactString(node);
  if (Array.isArray(node)) return node.map(redactStringsDeep);
  if (node && typeof node === 'object') {
    const copy = {};
    for (const [k, v] of Object.entries(node)) copy[k] = redactStringsDeep(v);
    return copy;
  }
  return node;
}

function redactFrame(frame) {
  if (!frame || typeof frame !== 'object') return redactStringsDeep(frame);
  const copy = redactStringsDeep(frame);
  const tier = copy?.result?._meta?.antigravity?.tier;
  if (tier && typeof tier === 'object') {
    tier.name = 'REDACTED_TIER_NAME';
    tier.id = 'redacted-tier-id';
  }
  const update = copy?.params?.update;
  if (update?.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
    update.availableCommands = update.availableCommands.filter((c) => BUILTIN_COMMANDS.has(c?.name));
  }
  if (Array.isArray(copy?.result?.sessions)) {
    copy.result.sessions = copy.result.sessions.map((entry, idx) => {
      if (entry && probeSessionIds.has(entry.sessionId)) return entry;
      return {
        sessionId: `redacted-session-${idx + 1}`,
        cwd: '/Users/USER/REDACTED',
        title: 'REDACTED',
        updatedAt: '1970-01-01T00:00:00Z',
      };
    });
  }
  return copy;
}

const record = (dir, frame) => {
  const sid = frame?.result?.sessionId;
  if (typeof sid === 'string' && sid) probeSessionIds.add(sid);
  out.write(JSON.stringify({ t: Date.now() - t0, dir, frame: redactFrame(frame) }) + '\n');
};

const child = spawn('agy', ['acp', ...extraArgs], { cwd: workspace, stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

let nextId = 1;
const pending = new Map();
const updates = [];
let heldPermission = null;
let onUpdate = () => {};

function send(frame) { record('client->agent', frame); child.stdin.write(JSON.stringify(frame) + '\n'); }
function request(method, params, timeoutMs = 120000) {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method, params });
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ timeout: true }); }, timeoutMs);
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
  });
}
function notify(method, params) { send({ jsonrpc: '2.0', method, params }); }

let buf = '';
child.stdout.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { record('agent->client:unparsed', line); continue; }
    record('agent->client', msg);
    if (msg.id !== undefined && msg.method === undefined) { pending.get(msg.id)?.(msg); pending.delete(msg.id); continue; }
    if (msg.method === 'session/update') { updates.push(msg.params); onUpdate(msg.params); continue; }
    if (msg.method === 'session/request_permission') {
      const options = msg.params?.options ?? [];
      if (permissionPolicy === 'hold') { heldPermission = msg; onUpdate({ held: true }); continue; }
      const wanted = permissionPolicy === 'allow' ? 'allow_once' : 'reject_once';
      const pick = options.find((o) => o.kind === wanted) ?? options[0];
      send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: pick?.optionId } } });
      continue;
    }
    if (msg.id !== undefined) {
      // Any other agent->client request: the probe advertises no fs/terminal capability.
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by probe client' } });
    }
  }
});

const clientInfo = { name: 'codepilot', title: 'CodePilot', version: process.env.PROBE_CLIENT_VERSION || '0.0.0-probe' };
const text = (t) => [{ type: 'text', text: t }];
const summary = {};

async function handshake() {
  summary.initialize = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo,
  }, 30000);
  summary.newSession = await request('session/new', { cwd: workspace, mcpServers: [] }, 60000);
  return summary.newSession?.result?.sessionId;
}

const scenarios = {
  async handshake() { await handshake(); },
  async text() {
    const sessionId = await handshake();
    summary.sessionId = sessionId;
    summary.prompt = await request('session/prompt', {
      sessionId,
      prompt: text(process.env.PROBE_PROMPT || 'Reply with exactly the word: apple. Nothing else.'),
    });
  },
  async mode_tool() {
    const sessionId = await handshake();
    summary.sessionId = sessionId;
    if (process.env.PROBE_MODE) {
      summary.setMode = await request('session/set_mode', { sessionId, modeId: process.env.PROBE_MODE }, 30000);
    }
    summary.prompt = await request(
      'session/prompt',
      {
        sessionId,
        prompt: text(
          process.env.PROBE_PROMPT
          || 'Create a file named hello.txt in the current directory containing exactly: hello from probe. Then run the shell command `cat hello.txt` and tell me its output.',
        ),
      },
      240000,
    );
  },
  async tool() {
    const sessionId = await handshake();
    summary.prompt = await request('session/prompt', { sessionId, prompt: text(process.env.PROBE_PROMPT || 'Create a file named hello.txt in the current directory containing exactly: hello from probe. Then run the shell command `cat hello.txt` and tell me its output.') }, 240000);
  },
  async cancel() {
    const sessionId = await handshake();
    const p = request('session/prompt', { sessionId, prompt: text(process.env.PROBE_PROMPT || 'Run the shell command `echo cancel_probe` and tell me its output.') }, 120000);
    await new Promise((resolve) => { onUpdate = () => { if (heldPermission) resolve(); }; setTimeout(resolve, 60000); });
    notify('session/cancel', { sessionId });
    summary.prompt = await p;
  },
  async resume() {
    const sessionId = await handshake();
    summary.prompt = await request('session/prompt', { sessionId, prompt: text('Remember the code word: persimmon. Reply with exactly: ok') });
    summary.list = await request('session/list', {}, 30000);
    summary.sessionId = sessionId;
  },
  async load() {
    summary.initialize = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo }, 30000);
    const sessionId = process.env.PROBE_SESSION_ID;
    const method = process.env.PROBE_LOAD_METHOD || 'session/load';
    summary.load = await request(method, { sessionId, cwd: workspace, mcpServers: [] }, 60000);
    summary.updatesAfterLoad = updates.length;
    summary.prompt = await request(
      'session/prompt',
      {
        sessionId,
        prompt: text(
          process.env.PROBE_PROMPT
          || 'What code word did I ask you to remember? Answer with just that word.',
        ),
      },
      240000,
    );
  },
  async raw() {
    const sessionId = await handshake();
    summary.prompt = await request('session/prompt', { sessionId, prompt: JSON.parse(process.env.PROBE_PROMPT_JSON) });
  },
  async concurrent() {
    const a = await handshake();
    const second = await request('session/new', { cwd: workspace, mcpServers: [] }, 60000);
    const b = second?.result?.sessionId;
    const [ra, rb] = await Promise.all([
      request('session/prompt', { sessionId: a, prompt: text('Count from 1 to 12, one number per line, nothing else.') }),
      request('session/prompt', { sessionId: b, prompt: text('List the first 12 letters of the alphabet, one per line, nothing else.') }),
    ]);
    summary.concurrent = { a, b, ra, rb };
  },
  async resume_only() {
    summary.initialize = await request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo }, 30000);
    const sessionIds = (process.env.PROBE_SESSION_IDS || process.env.PROBE_SESSION_ID || '').split(',').filter(Boolean);
    summary.resumes = [];
    for (const sid of sessionIds) {
      const res = await request('session/resume', { sessionId: sid, cwd: workspace, mcpServers: [] }, 60000);
      summary.resumes.push({ sessionId: sid, cwd: workspace, response: res });
    }
    if (process.env.PROBE_PROMPT && sessionIds.length === 1 && !summary.resumes[0]?.response?.error) {
      summary.prompt = await request(
        'session/prompt',
        { sessionId: sessionIds[0], prompt: text(process.env.PROBE_PROMPT) },
        240000,
      );
    }
  },
  async config() {
    const sessionId = await handshake();
    const calls = JSON.parse(process.env.PROBE_CALLS || '[]');
    summary.calls = [];
    for (const [method, params] of calls) summary.calls.push([method, await request(method, { sessionId, ...params }, 30000)]);
  },
};

try {
  await scenarios[scenario]();
} catch (error) {
  summary.error = String(error?.stack || error);
}
summary.updateKinds = [...new Set(updates.map((u) => u?.update?.sessionUpdate))];
summary.workspace = workspace;
summary.workspaceFiles = fs.existsSync(workspace) ? fs.readdirSync(workspace) : [];
child.stdin.end();
await new Promise((resolve) => { child.on('exit', (code, signal) => { summary.exit = { code, signal }; resolve(); }); setTimeout(() => { child.kill(); resolve(); }, 8000); });
summary.stderr = stderr.slice(0, 4000);
out.end();
console.log(JSON.stringify(summary, null, 2));
