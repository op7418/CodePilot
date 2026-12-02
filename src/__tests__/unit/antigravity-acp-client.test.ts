/**
 * Phase 1 contract tests for `AntigravityAcpClient` driven by real, redacted
 * `agy` 1.5.21 frames copied into `src/__tests__/fixtures/antigravity-acp/`.
 *
 * Runs completely offline without credentials or spawning any real `agy` binary.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  ACP_SUPPRESS_RESPONSE,
  AntigravityAcpClient,
  AntigravityProtocolVersionError,
  AntigravityRequestAbortedError,
  AntigravityRpcError,
  type AntigravityAcpTransport,
} from '@/lib/antigravity/acp-client';
import {
  ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE,
  getAcpUpdateText,
  type AcpJsonRpcMessage,
  type AcpSessionUpdate,
} from '@/lib/antigravity/types';

const FIXTURE_DIR = path.resolve(__dirname, '../fixtures/antigravity-acp');

interface CapturedFrameRow {
  t: number;
  dir: 'client->agent' | 'agent->client';
  frame: Record<string, unknown>;
}

function loadFixture(name: string): CapturedFrameRow[] {
  const fullPath = path.join(FIXTURE_DIR, name);
  return fs
    .readFileSync(fullPath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CapturedFrameRow);
}

/**
 * Deterministic in-memory transport that replays recorded `agent->client`
 * frames whenever the client emits the matching `client->agent` frame.
 */
function createFixtureReplayTransport(fixtureName: string) {
  const rows = loadFixture(fixtureName);
  let cursor = 0;
  let messageHandler: ((line: string) => void) | null = null;
  const closeHandlers = new Set<(reason?: Error) => void>();
  let closed = false;
  let closeReason: Error | undefined;
  const sentFrames: Record<string, unknown>[] = [];

  function flushServerFrames() {
    while (cursor < rows.length && rows[cursor].dir === 'agent->client') {
      const frame = rows[cursor].frame;
      cursor += 1;
      const line = JSON.stringify(frame);
      queueMicrotask(() => {
        if (!closed && messageHandler) messageHandler(line);
      });
    }
  }

  const transport: AntigravityAcpTransport = {
    send(raw: string) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      sentFrames.push(parsed);

      const expected = rows[cursor];
      assert.ok(
        expected && expected.dir === 'client->agent',
        `Unexpected client->agent frame at cursor ${cursor} in ${fixtureName}: ${raw}`,
      );
      if ('method' in expected.frame) {
        assert.equal(parsed.method, expected.frame.method);
      }
      if ('id' in expected.frame) {
        assert.equal(parsed.id, expected.frame.id);
      }
      cursor += 1;
      flushServerFrames();
    },
    onMessage(handler) {
      messageHandler = handler;
      return () => {
        if (messageHandler === handler) messageHandler = null;
      };
    },
    onClose(handler) {
      if (closed) {
        handler(closeReason);
        return () => { /* already closed */ };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {
      closed = true;
      messageHandler = null;
    },
  };

  return {
    transport,
    rows,
    sentFrames,
    assertAllConsumed() {
      assert.equal(
        cursor,
        rows.length,
        `Expected all ${rows.length} fixture rows in ${fixtureName} to be consumed, stopped at ${cursor}`,
      );
    },
  };
}

function createManualTransport() {
  let messageHandler: ((line: string) => void) | null = null;
  const closeHandlers = new Set<(reason?: Error) => void>();
  let closed = false;
  let closeReason: Error | undefined;
  const sent: string[] = [];

  const transport: AntigravityAcpTransport = {
    send(message: string) {
      sent.push(message);
    },
    onMessage(handler) {
      messageHandler = handler;
      return () => {
        if (messageHandler === handler) messageHandler = null;
      };
    },
    onClose(handler) {
      if (closed) {
        handler(closeReason);
        return () => { /* already closed */ };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {
      closed = true;
      messageHandler = null;
    },
  };

  return {
    transport,
    sent,
    emit(line: string) {
      assert.ok(messageHandler, 'message handler not attached');
      messageHandler(line);
    },
    emitJson(frame: AcpJsonRpcMessage | Record<string, unknown>) {
      this.emit(JSON.stringify(frame));
    },
    emitClose(reason?: Error) {
      if (closed) return;
      closed = true;
      closeReason = reason;
      for (const h of [...closeHandlers]) h(reason);
    },
    flush: () => new Promise<void>((r) => setImmediate(r)),
  };
}

describe('AntigravityAcpClient — fixture contract replay', () => {
  it('replays handshake.ndjson: initialize + session/new with compliant clientInfo and empty mcpServers', async () => {
    const replay = createFixtureReplayTransport('handshake.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    const init = await client.initialize();
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentInfo.name, 'Antigravity ACP Server');
    assert.equal(init.agentInfo.version, '1.5.21');
    assert.equal(client.initialized, true);

    const session = await client.createSession('/tmp/agy-acp-probe-ikKx1I');
    assert.equal(session.sessionId, '8e1ce9a6-f8b8-4b94-bd63-a99389030257');
    await new Promise((r) => setImmediate(r));

    const snap = client.getSessionState(session.sessionId);
    assert.ok(snap);
    assert.equal(snap.status, 'idle');
    assert.equal(snap.currentModelId, 'gemini-4-neon-high');
    assert.equal(snap.currentModeId, 'default');
    assert.equal(snap.tier?.name, 'REDACTED_TIER_NAME');
    assert.deepEqual(snap.contextUsage, { used: 0, size: 1048576 });

    // Verify exact compliance on sent frames.
    assert.equal(replay.sentFrames.length, 2);
    assert.deepEqual(replay.sentFrames[0], {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'codepilot',
          title: 'CodePilot',
          version: '0.69.0',
        },
      },
    });
    assert.deepEqual(replay.sentFrames[1], {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: {
        cwd: '/tmp/agy-acp-probe-ikKx1I',
        mcpServers: [],
      },
    });

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays text-turn.ndjson: streams chunks, updates title/usage, and transitions idle -> running -> idle', async () => {
    const replay = createFixtureReplayTransport('text-turn.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    await client.initialize();
    const session = await client.createSession('/tmp/agy-acp-probe');
    const chunks: string[] = [];
    const seenUpdates: string[] = [];
    client.onSessionUpdate(session.sessionId, (update) => {
      seenUpdates.push(update.sessionUpdate);
      const text = getAcpUpdateText(update, 'agent_message_chunk');
      if (text) chunks.push(text);
    });

    const promptPromise = client.prompt(session.sessionId, [
      { type: 'text', text: 'Reply with exactly the word: apple. Nothing else.' },
    ]);
    assert.equal(client.getSessionState(session.sessionId)?.status, 'running');
    assert.equal(client.hasActiveTurns(), true);

    const turnResult = await promptPromise;
    assert.equal(turnResult.stopReason, 'end_turn');
    assert.ok((turnResult.usage?.totalTokens ?? 0) > 0);
    assert.equal(chunks.join('').trim(), 'apple');
    assert.ok(seenUpdates.includes('session_info_update'));
    assert.ok(seenUpdates.includes('usage_update'));

    const snap = client.getSessionState(session.sessionId);
    assert.ok(snap);
    assert.equal(snap.status, 'idle');
    assert.equal(client.hasActiveTurns(), false);
    assert.ok(snap.title && snap.title.length > 0);
    assert.ok((snap.contextUsage?.used ?? 0) > 0);
    assert.equal(snap.lastTurn?.stopReason, 'end_turn');

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays tool-permission-allow.ndjson: handles 2 server permission requests with diff and completes turn', async () => {
    const replay = createFixtureReplayTransport('tool-permission-allow.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    const seenPermissions: Array<{ id: number | string; toolName?: string; hasDiff: boolean }> = [];
    client.onPermissionRequest(async (req) => {
      const snapWhileWaiting = client.getSessionState(req.sessionId);
      assert.equal(snapWhileWaiting?.status, 'awaiting_permission');
      const hasDiff = (req.toolCall.content ?? []).some((item) => item.type === 'diff');
      seenPermissions.push({ id: req.requestId, toolName: req.toolCall.name, hasDiff });
      assert.deepEqual(
        req.options.map((o) => ({ optionId: o.optionId, kind: o.kind })),
        [
          { optionId: 'allow', kind: 'allow_once' },
          { optionId: 'deny', kind: 'reject_once' },
        ],
      );
      return { outcome: 'selected', optionId: 'allow' };
    });

    await client.initialize();
    const session = await client.createSession('/tmp/agy-acp-probe');
    const messageChunks: string[] = [];
    client.onSessionUpdate(session.sessionId, (update) => {
      const text = getAcpUpdateText(update, 'agent_message_chunk');
      if (text) messageChunks.push(text);
    });

    const result = await client.prompt(session.sessionId, [
      { type: 'text', text: 'Create hello.txt and run cat hello.txt' },
    ]);

    assert.equal(result.stopReason, 'end_turn');
    assert.deepEqual(seenPermissions, [
      { id: '1', toolName: 'write_file', hasDiff: true },
      { id: '2', toolName: 'run_command', hasDiff: false },
    ]);
    assert.match(messageChunks.join(''), /hello from probe/);

    const snap = client.getSessionState(session.sessionId);
    assert.ok(snap);
    assert.equal(snap.status, 'idle');
    assert.equal(snap.toolCalls.length, 2);
    assert.ok(snap.toolCalls.every((tc) => tc.status === 'completed'));

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays tool-permission-deny.ndjson: denies write_file, tool fails, turn ends with no model text', async () => {
    const replay = createFixtureReplayTransport('tool-permission-deny.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    client.onPermissionRequest(async () => ({ outcome: 'selected', optionId: 'deny' }));

    await client.initialize();
    const session = await client.createSession('/tmp/agy-acp-probe');
    const thoughts: string[] = [];
    const texts: string[] = [];
    client.onSessionUpdate(session.sessionId, (update) => {
      const thought = getAcpUpdateText(update, 'agent_thought_chunk');
      if (thought) thoughts.push(thought);
      const text = getAcpUpdateText(update, 'agent_message_chunk');
      if (text) texts.push(text);
    });

    const result = await client.prompt(session.sessionId, [
      { type: 'text', text: 'Create hello.txt' },
    ]);

    assert.equal(result.stopReason, 'end_turn');
    assert.ok(thoughts.join('').length > 0);
    assert.equal(texts.length, 0);

    const snap = client.getSessionState(session.sessionId);
    assert.ok(snap);
    assert.equal(snap.status, 'idle');
    assert.equal(snap.toolCalls.length, 1);
    assert.equal(snap.toolCalls[0].status, 'failed');

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays cancel-during-permission.ndjson: sends session/cancel, suppresses permission response, resolves cancelled', async () => {
    const replay = createFixtureReplayTransport('cancel-during-permission.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    let permissionSignalAborted = false;
    let releaseLatePermission!: (decision: { outcome: 'selected'; optionId: string }) => void;
    let permissionArrived!: () => void;
    const permissionArrivedPromise = new Promise<void>((resolve) => {
      permissionArrived = resolve;
    });

    client.onPermissionRequest(async (req) => {
      req.signal.addEventListener('abort', () => {
        permissionSignalAborted = true;
      });
      permissionArrived();
      // Deliberately return a late decision even after cancel to prove the
      // client suppresses the response and never emits a JSON-RPC reply.
      return new Promise((resolve) => {
        releaseLatePermission = resolve;
      });
    });

    await client.initialize();
    const session = await client.createSession('/tmp/agy-acp-probe');
    const promptPromise = client.prompt(session.sessionId, [
      { type: 'text', text: 'Create hello.txt' },
    ]);

    await permissionArrivedPromise;
    assert.equal(client.getSessionState(session.sessionId)?.status, 'awaiting_permission');
    assert.deepEqual(client.getSessionState(session.sessionId)?.pendingPermissionIds, ['1']);

    await client.cancelSession(session.sessionId);
    assert.equal(permissionSignalAborted, true);
    assert.deepEqual(client.getSessionState(session.sessionId)?.pendingPermissionIds, []);

    // Resolve the stalled handler late — must NOT send any response frame.
    releaseLatePermission({ outcome: 'selected', optionId: 'allow' });
    await new Promise((r) => setImmediate(r));

    const result = await promptPromise;
    assert.equal(result.stopReason, 'cancelled');
    assert.equal(client.getSessionState(session.sessionId)?.status, 'idle');
    assert.equal(client.getSessionState(session.sessionId)?.toolCalls[0]?.status, 'failed');

    // Ensure no client->agent response frame for id "1" was ever emitted.
    assert.equal(
      replay.sentFrames.some((f) => f.id === '1'),
      false,
    );
    assert.ok(replay.sentFrames.some((f) => f.method === 'session/cancel'));

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays session-resume-no-replay.ndjson: resumes without history replay and completes follow-up turn', async () => {
    const replay = createFixtureReplayTransport('session-resume-no-replay.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    const resumeRow = replay.rows.find(
      (r) => r.dir === 'client->agent' && r.frame.method === 'session/resume',
    );
    assert.ok(resumeRow);
    const params = resumeRow.frame.params as { sessionId: string; cwd: string };

    await client.initialize();
    const resumed = await client.resumeSession(params.sessionId, params.cwd);
    assert.equal(resumed.sessionId, params.sessionId);

    const updates: AcpSessionUpdate[] = [];
    client.onSessionUpdate(resumed.sessionId, (u) => updates.push(u));

    const result = await client.prompt(resumed.sessionId, [
      { type: 'text', text: 'What was the codeword?' },
    ]);
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(
      updates.some((u) => u.sessionUpdate === 'user_message_chunk'),
      false,
    );

    const resumeSent = replay.sentFrames.find((f) => f.method === 'session/resume');
    assert.deepEqual((resumeSent?.params as Record<string, unknown>).mcpServers, []);

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays config-options-and-mode.ndjson: updates configOptions/mode, rejects invalid model, and closes session', async () => {
    const replay = createFixtureReplayTransport('config-options-and-mode.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    await client.initialize();
    const session = await client.createSession('/tmp/agy-acp-probe');
    const sid = session.sessionId;

    // 1. set_config_option model -> gemini-4-hydrogen
    const res1 = await client.setConfigOption(sid, 'model', 'gemini-4-hydrogen');
    assert.equal(res1.configOptions.find((o) => o.id === 'model')?.currentValue, 'gemini-4-hydrogen');

    // 2. set_config_option thought_level -> low
    const res2 = await client.setConfigOption(sid, 'thought_level', 'low');
    assert.equal(res2.configOptions.find((o) => o.id === 'thought_level')?.currentValue, 'low');

    // 3. set_mode -> plan
    await client.setMode(sid, 'plan');
    assert.equal(client.getSessionState(sid)?.currentModeId, 'plan');

    // 4. set_model -> gemini-4-carbon-low
    await client.setModel(sid, 'gemini-4-carbon-low');
    assert.equal(client.getSessionState(sid)?.currentModelId, 'gemini-4-carbon-low');

    // 5. invalid model -> rejects with AntigravityRpcError(-32602), session stays usable
    await assert.rejects(
      client.setConfigOption(sid, 'model', 'not-a-model'),
      (err: unknown) => {
        assert.ok(err instanceof AntigravityRpcError);
        assert.equal(err.code, -32602);
        assert.match(err.message, /Unknown model ID/);
        return true;
      },
    );
    await new Promise((r) => setImmediate(r));
    // Verify config_option_update narrowed thought_level for gemini-4-carbon (no xhigh)
    const thoughtOpt = client
      .getSessionState(sid)
      ?.configOptions.find((o) => o.id === 'thought_level');
    assert.deepEqual(
      thoughtOpt?.options.map((o) => o.value),
      ['low', 'medium', 'high'],
    );

    // 6. session/close
    await client.closeSession(sid);
    assert.equal(client.getSessionState(sid)?.status, 'closed');

    replay.assertAllConsumed();
    await client.dispose();
  });

  it('replays two-sessions-one-process.ndjson: isolates interleaved notifications across two concurrent sessions', async () => {
    const replay = createFixtureReplayTransport('two-sessions-one-process.ndjson');
    const client = new AntigravityAcpClient(replay.transport, { version: '0.69.0' });

    await client.initialize();
    const s1 = await client.createSession('/tmp/agy-acp-probe');
    const s2 = await client.createSession('/tmp/agy-acp-probe');
    assert.notEqual(s1.sessionId, s2.sessionId);

    const text1: string[] = [];
    const text2: string[] = [];
    client.onSessionUpdate(s1.sessionId, (u) => {
      const text = getAcpUpdateText(u, 'agent_message_chunk');
      if (text) text1.push(text);
    });
    client.onSessionUpdate(s2.sessionId, (u) => {
      const text = getAcpUpdateText(u, 'agent_message_chunk');
      if (text) text2.push(text);
    });

    const [r1, r2] = await Promise.all([
      client.prompt(s1.sessionId, [{ type: 'text', text: 'Reply with ONE' }]),
      client.prompt(s2.sessionId, [{ type: 'text', text: 'Reply with TWO' }]),
    ]);

    assert.equal(r1.stopReason, 'end_turn');
    assert.equal(r2.stopReason, 'end_turn');
    assert.ok(text1.join('').length > 0);
    assert.ok(text2.join('').length > 0);
    assert.notEqual(text1.join('').trim(), text2.join('').trim());
    assert.equal(client.getSessionState(s1.sessionId)?.status, 'idle');
    assert.equal(client.getSessionState(s2.sessionId)?.status, 'idle');
    assert.equal(client.hasActiveTurns(), false);

    replay.assertAllConsumed();
    await client.dispose();
  });
});

describe('AntigravityAcpClient — handshake validation, errors, and resilience', () => {
  it('fails closed on unsupported protocolVersion or missing agentInfo with exact Chinese message', async () => {
    const cases: Array<Record<string, unknown>> = [
      { protocolVersion: 2, agentInfo: { name: 'Antigravity ACP Server', version: '2.0.0' } },
      { protocolVersion: 1, agentInfo: null },
      { protocolVersion: 1, agentInfo: { name: '', version: '1.5.21' } },
      { protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '' } },
    ];

    for (const badResult of cases) {
      const mock = createManualTransport();
      const client = new AntigravityAcpClient(mock.transport, { version: '0.69.0' });
      const initPromise = client.initialize();
      await mock.flush();
      const req = JSON.parse(mock.sent[0]);
      mock.emitJson({ jsonrpc: '2.0', id: req.id, result: badResult });

      await assert.rejects(initPromise, (err: unknown) => {
        assert.ok(err instanceof AntigravityProtocolVersionError);
        assert.ok(err.message.includes(ANTIGRAVITY_UNSUPPORTED_VERSION_MESSAGE));
        return true;
      });
      assert.equal(client.initialized, false);
      await client.dispose();
    }
  });

  it('classifies -32000 Authentication required as isAuthRequired', async () => {
    const mock = createManualTransport();
    const client = new AntigravityAcpClient(mock.transport, { version: '0.69.0' });
    const reqPromise = client.request('session/new', { cwd: '/tmp', mcpServers: [] });
    await mock.flush();
    const req = JSON.parse(mock.sent[0]);
    mock.emitJson({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32000, message: 'Authentication required' },
    });

    await assert.rejects(reqPromise, (err: unknown) => {
      assert.ok(err instanceof AntigravityRpcError);
      assert.equal(err.code, -32000);
      assert.equal(err.isAuthRequired, true);
      return true;
    });
    await client.dispose();
  });

  it('ignores unparseable lines without crashing and continues delivering valid frames', async () => {
    const mock = createManualTransport();
    const malformedBytes: number[] = [];
    const client = new AntigravityAcpClient(mock.transport, {
      version: '0.69.0',
      onMalformedLine: (bytes) => malformedBytes.push(bytes),
    });

    const promise = client.request<{ ok: boolean }>('session/close', { sessionId: 's1' });
    await mock.flush();
    const req = JSON.parse(mock.sent[0]);

    mock.emit('not valid json {{{');
    mock.emit('[1, 2, 3]');
    mock.emitJson({ jsonrpc: '2.0', id: req.id, result: { ok: true } });

    const result = await promise;
    assert.deepEqual(result, { ok: true });
    assert.equal(malformedBytes.length, 2);
    await client.dispose();
  });

  it('rejects all pending requests and aborts pending permissions immediately when transport exits', async () => {
    const mock = createManualTransport();
    const client = new AntigravityAcpClient(mock.transport, { version: '0.69.0' });

    let permAborted = false;
    client.onPermissionRequest(async (req) => {
      req.signal.addEventListener('abort', () => {
        permAborted = true;
      });
      await new Promise(() => { /* wait until aborted */ });
      return 'cancelled' as const;
    });

    const p1 = client.request('session/new', { cwd: '/tmp', mcpServers: [] });
    const p2 = client.request('session/prompt', { sessionId: 's1', prompt: [] });
    await mock.flush();

    // Inject a pending server permission request
    mock.emitJson({
      jsonrpc: '2.0',
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 's1',
        toolCall: { toolCallId: 'tc-1', name: 'write_file' },
        options: [{ optionId: 'allow', kind: 'allow_once' }],
      },
    });
    await mock.flush();

    mock.emitClose(new Error('agy exited unexpectedly'));

    await assert.rejects(p1, /agy exited unexpectedly/);
    await assert.rejects(p2, /agy exited unexpectedly/);
    assert.equal(permAborted, true);
    assert.equal(client.isClosed, true);
    assert.equal(client.pendingRequestCount, 0);

    // Subsequent requests fast-fail without hanging.
    await assert.rejects(client.request('initialize'), /agy exited unexpectedly/);
  });

  it('enforces per-request timeout and AbortSignal while dropping late responses', async () => {
    const mock = createManualTransport();
    const client = new AntigravityAcpClient(mock.transport, {
      version: '0.69.0',
      requestTimeoutMs: 30,
    });

    const timedOut = client.request('initialize');
    await mock.flush();
    const req1 = JSON.parse(mock.sent[0]);
    await assert.rejects(timedOut, /timeout/i);
    // Late response must be silently dropped.
    mock.emitJson({ jsonrpc: '2.0', id: req1.id, result: { ok: true } });

    const ac = new AbortController();
    const aborted = client.request('session/new', { cwd: '/tmp', mcpServers: [] }, {
      signal: ac.signal,
      timeoutMs: 0,
    });
    await mock.flush();
    ac.abort();
    await assert.rejects(aborted, AntigravityRequestAbortedError);
    assert.equal(client.pendingRequestCount, 0);

    await client.dispose();
  });

  it('replies -32601 to unregistered server requests and supports ACP_SUPPRESS_RESPONSE', async () => {
    const mock = createManualTransport();
    const client = new AntigravityAcpClient(mock.transport, { version: '0.69.0' });
    client.onServerRequest('custom/silent', () => ACP_SUPPRESS_RESPONSE);

    // Attach transport via a notification send
    await client.notify('session/cancel', { sessionId: 's0' });

    mock.emitJson({
      jsonrpc: '2.0',
      id: 'srv-1',
      method: 'session/request_permission',
      params: { sessionId: 's0', toolCall: { toolCallId: 'tc' }, options: [] },
    });
    mock.emitJson({
      jsonrpc: '2.0',
      id: 'srv-2',
      method: 'custom/silent',
      params: {},
    });
    await mock.flush();

    const replies = mock.sent.map((s) => JSON.parse(s));
    const reply1 = replies.find((r) => r.id === 'srv-1');
    assert.equal(reply1?.error?.code, -32601);
    assert.equal(replies.some((r) => r.id === 'srv-2'), false);

    await client.dispose();
  });
});
