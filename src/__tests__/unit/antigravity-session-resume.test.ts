/**
 * Phase 4 offline contract tests for Antigravity session persistence & resume:
 * - Additive DB schema (`chat_sessions.antigravity_session_id`), session-store
 *   cross-runtime isolation, and `route_revision` immutability on ref writes.
 * - Immediate `antigravity_session_id` persistence right after `session/new`
 *   (before `session/prompt`), so mid-first-turn crashes preserve partial
 *   content and recover via `session/resume` on the next send.
 * - Cold resume after idle recycle or app restart using real captured fixture
 *   (`session-resume-no-replay.ndjson`) strictly via `session/resume` (never
 *   `session/load` or `session/list`).
 * - Lost-session UX: `session/resume` RPC failure surfaces exact Chinese
 *   message ("Antigravity 里的这段会话找不到了") with `ANTIGRAVITY_SESSION_NOT_FOUND`
 *   WITHOUT silently opening a new session or clearing the DB ref; user-confirmed
 *   `POST /api/chat/sessions/[id]/antigravity-session/reset` clears the ref,
 *   inserts `[__ANTIGRAVITY_NEW_SESSION__]` divider marker, and lets the next
 *   turn open a fresh `session/new` without replaying old history.
 * - Deleting a CodePilot chat leaves `agy`'s own conversation records untouched.
 *
 * Runs completely offline with CODEX_DISABLED=1 and ANTIGRAVITY_DISABLED=1;
 * NEVER spawns real `agy`.
 */

import '../db-isolation.setup';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import {
  AntigravityAcpClient,
  type AntigravityAcpTransport,
} from '@/lib/antigravity/acp-client';
import { ANTIGRAVITY_ACCOUNT_PROVIDER_ID } from '@/lib/antigravity/models';
import {
  createAntigravityRuntime,
  type AntigravityLiveSessionState,
} from '@/lib/antigravity/runtime';
import {
  ANTIGRAVITY_SESSION_NOT_FOUND_CODE,
  ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE,
  isAntigravitySessionNotFoundRpcError,
  parseAntigravitySessionNotFoundPayload,
} from '@/lib/antigravity/session-error';
import type { AcpJsonRpcId } from '@/lib/antigravity/types';
import {
  ANTIGRAVITY_NEW_SESSION_MARKER,
  buildAntigravityNewSessionMarker,
  parseAntigravityNewSessionMarker,
} from '@/components/chat/AntigravitySessionDivider';
import {
  classifyLegacyRuntimeBinding,
  isInternalRuntimeSwitchMarker,
} from '@/lib/runtime/thread-execution-binding';
import { __setRuntimeRolloutOverrideForTest } from '@/lib/runtime/runtime-catalog';
import {
  clearRuntimeSessionRef,
  getRuntimeSessionRef,
  setRuntimeSessionRef,
} from '@/lib/runtime/session-store';
import { collectStreamResponse } from '@/lib/chat-collect-stream-response';
import { POST as resetAntigravitySessionRoute } from '@/app/api/chat/sessions/[id]/antigravity-session/reset/route';
import { DELETE as deleteSessionRoute } from '@/app/api/chat/sessions/[id]/route';
import {
  acquireSessionLock,
  createSession,
  deleteSession,
  getMessages,
  getSession,
  releaseSessionLock,
  updateSessionRouteCas,
} from '@/lib/db';

const FIXTURE_DIR = path.resolve(__dirname, '../fixtures/antigravity-acp');

interface RawJsonRpcFrame {
  jsonrpc?: string;
  id?: AcpJsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}

interface FixtureRow {
  dir: 'client->agent' | 'agent->client';
  frame: RawJsonRpcFrame;
}

function loadFixture(filename: string): FixtureRow[] {
  return fs
    .readFileSync(path.join(FIXTURE_DIR, filename), 'utf8')
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as FixtureRow);
}

class ScriptedAcpTransport implements AntigravityAcpTransport {
  readonly sent: RawJsonRpcFrame[] = [];
  private messageHandlers = new Set<(line: string) => void>();
  private closeHandlers = new Set<(reason?: Error) => void>();
  private closed = false;
  private onSend?: (msg: RawJsonRpcFrame) => void;

  setOnSend(handler: (msg: RawJsonRpcFrame) => void): void {
    this.onSend = handler;
  }

  send(line: string): void {
    const parsed = JSON.parse(line.trim()) as RawJsonRpcFrame;
    this.sent.push(parsed);
    this.onSend?.(parsed);
  }

  onMessage(handler: (line: string) => void): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onClose(handler: (reason?: Error) => void): () => void {
    if (this.closed) {
      handler(new Error('transport already closed'));
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  emitFromAgent(frame: RawJsonRpcFrame): void {
    if (this.closed) return;
    const raw = JSON.stringify(frame);
    for (const h of [...this.messageHandlers]) h(raw);
  }

  async close(reason?: Error): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const err = reason ?? new Error('Antigravity ACP process exited unexpectedly (code 1)');
    for (const h of [...this.closeHandlers]) h(err);
    this.closeHandlers.clear();
  }
}

interface ParsedSseEvent {
  type: string;
  data: string;
}

async function readAllSseEvents(stream: ReadableStream<string>): Promise<ParsedSseEvent[]> {
  const reader = stream.getReader();
  const events: ParsedSseEvent[] = [];
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += value;
    const chunks = buf.split('\n\n');
    buf = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const line = chunk.trim();
      if (!line.startsWith('data: ')) continue;
      events.push(JSON.parse(line.slice(6)) as ParsedSseEvent);
    }
  }
  return events;
}

describe('Phase 4 — DB schema, session-store isolation, and internal markers', () => {
  const createdSessionIds: string[] = [];

  afterEach(() => {
    for (const id of createdSessionIds.splice(0)) {
      try { deleteSession(id); } catch { /* ignore */ }
    }
  });

  it('persists antigravity_session_id via session-store without mutating route_revision or other runtime refs', () => {
    const session = createSession(
      'Antigravity Ref Test',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(session.id);

    const initialRevision = getSession(session.id)!.route_revision ?? 0;

    // Seed other runtimes' refs alongside Antigravity to verify cross-runtime isolation.
    setRuntimeSessionRef(session.id, { runtimeId: 'claude_code', token: 'sdk-keep-me' });
    setRuntimeSessionRef(session.id, {
      runtimeId: 'codex_runtime',
      token: 'codex-keep-me',
      metadata: { providerId: 'codex_account', mcpConfigFingerprint: 'fp-1' },
    });
    setRuntimeSessionRef(session.id, { runtimeId: 'antigravity_runtime', token: 'acp-sid-123' });

    assert.deepEqual(getRuntimeSessionRef(session.id, 'antigravity_runtime'), {
      runtimeId: 'antigravity_runtime',
      token: 'acp-sid-123',
    });
    assert.equal(getSession(session.id)!.antigravity_session_id, 'acp-sid-123');
    // DatabaseSchema.md #28: writing/clearing runtime session refs must NOT bump route_revision.
    assert.equal(getSession(session.id)!.route_revision, initialRevision);

    // Clearing antigravity_runtime preserves claude_code and codex_runtime refs.
    clearRuntimeSessionRef(session.id, 'antigravity_runtime');
    assert.equal(getRuntimeSessionRef(session.id, 'antigravity_runtime'), null);
    assert.equal(getRuntimeSessionRef(session.id, 'claude_code')?.token, 'sdk-keep-me');
    assert.equal(getRuntimeSessionRef(session.id, 'codex_runtime')?.token, 'codex-keep-me');
    assert.equal(getSession(session.id)!.route_revision, initialRevision);

    // updateSessionRouteCas with clearRuntimeRefFor='antigravity_runtime' clears ONLY antigravity_session_id.
    setRuntimeSessionRef(session.id, { runtimeId: 'antigravity_runtime', token: 'acp-sid-456' });
    const cas = updateSessionRouteCas({
      sessionId: session.id,
      expectedRouteRevision: initialRevision,
      route: {
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-4-carbon',
      },
      clearRuntimeRefFor: 'antigravity_runtime',
    });
    assert.equal(cas.ok, true);
    assert.equal(getRuntimeSessionRef(session.id, 'antigravity_runtime'), null);
    assert.equal(getRuntimeSessionRef(session.id, 'claude_code')?.token, 'sdk-keep-me');
    assert.equal(getRuntimeSessionRef(session.id, 'codex_runtime')?.token, 'codex-keep-me');
  });

  it('classifies legacy antigravity refs conservatively and treats new-session divider as internal marker', () => {
    assert.deepEqual(
      classifyLegacyRuntimeBinding({
        hasRealExecutionMessage: true,
        runtimePin: '',
        sdkSessionId: '',
        codexThreadId: '',
        antigravitySessionId: 'acp-legacy-1',
      }),
      { state: 'bound', runtimeId: 'antigravity_runtime', source: 'legacy_runtime_ref' },
    );
    assert.equal(
      classifyLegacyRuntimeBinding({
        hasRealExecutionMessage: true,
        runtimePin: '',
        sdkSessionId: 'sdk-1',
        codexThreadId: '',
        antigravitySessionId: 'acp-legacy-1',
      }).state,
      'legacy_unbound',
    );

    const marker = buildAntigravityNewSessionMarker();
    assert.equal(marker, ANTIGRAVITY_NEW_SESSION_MARKER);
    assert.equal(parseAntigravityNewSessionMarker(marker), true);
    assert.equal(parseAntigravityNewSessionMarker('hello world'), false);
    assert.equal(isInternalRuntimeSwitchMarker(marker), true);
    assert.equal(
      isInternalRuntimeSwitchMarker('[__RUNTIME_SWITCH__ from=claude_code to=antigravity_runtime]'),
      true,
    );
  });
});

describe('Phase 4 — Immediate persistence, mid-turn crash recovery, and fixture resume', () => {
  const createdSessionIds: string[] = [];
  let savedDisabled: string | undefined;

  beforeEach(() => {
    savedDisabled = process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_DISABLED = '1';
  });

  afterEach(() => {
    for (const id of createdSessionIds.splice(0)) {
      try { deleteSession(id); } catch { /* ignore */ }
    }
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
  });

  it('persists sessionId immediately after session/new, preserves partial text on mid-turn crash, and resumes via session/resume', async () => {
    const chatSession = createSession(
      'Crash Recovery Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);

    // Process 1: opens session `acp-crash-1`, streams partial text, then exits mid-turn.
    const t1 = new ScriptedAcpTransport();
    const c1 = new AntigravityAcpClient(t1, { version: '0.69.0', requestTimeoutMs: 5_000 });
    let persistedDuringPrompt: string | null = null;
    t1.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        queueMicrotask(() =>
          t1.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/new') {
        queueMicrotask(() =>
          t1.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'acp-crash-1',
              models: { availableModels: [], currentModelId: 'gemini-4-neon' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/prompt') {
        // Verify DB persistence ALREADY happened BEFORE session/prompt completes.
        persistedDuringPrompt = getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token ?? null;
        queueMicrotask(() => {
          t1.emitFromAgent({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-crash-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Partial answer before crash.' },
              },
            },
          });
          queueMicrotask(() => {
            void t1.close(new Error('Antigravity ACP process exited mid-turn (code 137)'));
          });
        });
      }
    });
    await c1.initialize();

    // Process 2: fresh process after crash — handles session/resume with the same sessionId.
    const t2 = new ScriptedAcpTransport();
    const c2 = new AntigravityAcpClient(t2, { version: '0.69.0', requestTimeoutMs: 5_000 });
    t2.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        queueMicrotask(() =>
          t2.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/resume') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        queueMicrotask(() =>
          t2.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: sid,
              models: { availableModels: [], currentModelId: 'gemini-4-neon' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        queueMicrotask(() => {
          t2.emitFromAgent({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Resumed after crash!' },
              },
            },
          });
          t2.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      }
    });
    await c2.initialize();

    let activeClient = c1;
    const liveSessions = new Map<string, AntigravityLiveSessionState>();
    const runtime = createAntigravityRuntime({
      getClient: async () => activeClient,
      isAvailable: () => true,
      liveSessions,
    });

    // Turn 1: stream tees into client + collectStreamResponse to prove partial text persists in DB.
    const turn1Stream = runtime.stream({
      prompt: 'write something long',
      callScene: 'interactive_chat',
      sessionId: chatSession.id,
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
    });
    const [forClient, forCollect] = turn1Stream.tee();
    const lockId = 'lock-crash-test';
    assert.equal(acquireSessionLock(chatSession.id, lockId, 'test', 60), true);
    let turn1Events: ParsedSseEvent[] = [];
    try {
      const [events] = await Promise.all([
        readAllSseEvents(forClient),
        collectStreamResponse(forCollect, chatSession.id, lockId, {}, () => {}, { suppressNotifications: true }),
      ]);
      turn1Events = events;
    } finally {
      releaseSessionLock(chatSession.id, lockId);
    }

    assert.equal(persistedDuringPrompt, 'acp-crash-1', 'sessionId must be persisted BEFORE session/prompt finishes');
    assert.equal(getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token, 'acp-crash-1');
    assert.equal(liveSessions.has(chatSession.id), false, 'in-memory live session must clear on crash');
    assert.equal(
      turn1Events.filter((e) => e.type === 'text').map((e) => e.data).join(''),
      'Partial answer before crash.',
    );
    assert.ok(turn1Events.some((e) => e.type === 'error'), 'mid-turn crash must emit an error event');

    // Partial assistant text MUST be persisted in DB with stream_status = 'error'.
    const savedAfterCrash = getMessages(chatSession.id).messages;
    assert.equal(savedAfterCrash.length, 1);
    assert.equal(savedAfterCrash[0].role, 'assistant');
    assert.equal(savedAfterCrash[0].stream_status, 'error');
    assert.ok(savedAfterCrash[0].content.includes('Partial answer before crash.'));

    // Turn 2: swap to respawned process 2 — MUST call session/resume (never session/new or session/load).
    activeClient = c2;
    const turn2Events = await readAllSseEvents(
      runtime.stream({
        prompt: 'please continue',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );

    assert.equal(turn2Events.filter((e) => e.type === 'error').length, 0);
    assert.equal(
      turn2Events.filter((e) => e.type === 'text').map((e) => e.data).join(''),
      'Resumed after crash!',
    );
    const t2Methods = t2.sent.map((f) => f.method);
    assert.ok(t2Methods.includes('session/resume'));
    assert.equal(t2Methods.includes('session/new'), false);
    assert.equal(t2Methods.includes('session/load'), false);
    assert.equal(t2Methods.includes('session/list'), false);
    const resumeCall = t2.sent.find((f) => f.method === 'session/resume');
    assert.equal((resumeCall?.params as { sessionId: string }).sessionId, 'acp-crash-1');
  });

  it('cold-resumes across simulated restart using captured session-resume-no-replay.ndjson fixture', async () => {
    const rows = loadFixture('session-resume-no-replay.ndjson');
    const resumeReq = rows.find((r) => r.dir === 'client->agent' && r.frame.method === 'session/resume');
    assert.ok(resumeReq?.frame.params);
    const fixtureSid = (resumeReq.frame.params as { sessionId: string }).sessionId;

    const chatSession = createSession(
      'Fixture Resume Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: fixtureSid });

    // Build fixture-driven transport matching client->agent requests to recorded responses + updates.
    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    const resumeResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === resumeReq.frame.id);
    const promptReq = rows.find((r) => r.dir === 'client->agent' && r.frame.method === 'session/prompt');
    const promptIdx = rows.indexOf(promptReq!);
    const afterPrompt = rows.slice(promptIdx + 1).filter((r) => r.dir === 'agent->client');

    transport.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        const initResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === 1);
        queueMicrotask(() =>
          transport.emitFromAgent({ ...initResp!.frame, id: msg.id }),
        );
        return;
      }
      if (msg.method === 'session/resume') {
        queueMicrotask(() =>
          transport.emitFromAgent({ ...resumeResp!.frame, id: msg.id }),
        );
        return;
      }
      if (msg.method === 'session/prompt') {
        queueMicrotask(() => {
          for (const row of afterPrompt) {
            if (row.frame.id !== undefined) {
              transport.emitFromAgent({ ...row.frame, id: msg.id });
            } else {
              transport.emitFromAgent(row.frame);
            }
          }
        });
      }
    });
    await client.initialize();

    // Empty liveSessions map simulates app restart or 5-min idle recycle.
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    const events = await readAllSseEvents(
      runtime.stream({
        prompt: 'What was my secret word?',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );

    assert.equal(events.filter((e) => e.type === 'error').length, 0);
    const fullText = events.filter((e) => e.type === 'text').map((e) => e.data).join('');
    assert.ok(fullText.length > 0, 'resumed turn must emit assistant text from fixture');
    assert.equal(transport.sent.some((f) => f.method === 'session/resume'), true);
    assert.equal(transport.sent.some((f) => f.method === 'session/new'), false);
    assert.equal(transport.sent.some((f) => f.method === 'session/load'), false);
    // Prompt carries ONLY the new user message (zero DB history replay).
    const sentPrompt = transport.sent.find((f) => f.method === 'session/prompt');
    assert.deepEqual((sentPrompt?.params as { prompt: unknown[] }).prompt, [
      { type: 'text', text: 'What was my secret word?' },
    ]);
  });
});

describe('Phase 4 — Lost-session fail-closed error, user-confirmed reset with divider, and safe delete', () => {
  const createdSessionIds: string[] = [];
  let savedDisabled: string | undefined;
  let savedRollout: string | undefined;

  beforeEach(() => {
    savedDisabled = process.env.ANTIGRAVITY_DISABLED;
    savedRollout = process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    process.env.ANTIGRAVITY_DISABLED = '1';
    process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';
  });

  afterEach(() => {
    __setRuntimeRolloutOverrideForTest('antigravity_runtime', null);
    for (const id of createdSessionIds.splice(0)) {
      try { deleteSession(id); } catch { /* ignore */ }
    }
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
    if (savedRollout === undefined) delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    else process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = savedRollout;
  });

  it('surfaces exact Chinese lost-session error without auto-creating a new session, then resets cleanly on explicit user confirmation', async () => {
    const chatSession = createSession(
      'Lost Session Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: 'acp-deleted-externally' });

    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    transport.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/resume') {
        const deletedFixture = loadFixture('resume-deleted-session.ndjson');
        const realErr = deletedFixture.find(
          (r) => r.dir === 'agent->client' && r.frame.error !== undefined,
        )?.frame.error as { code: number; message: string };
        assert.ok(realErr, 'resume-deleted-session.ndjson must contain real agy error frame');
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            error: realErr,
          }),
        );
        return;
      }
      if (msg.method === 'session/new') {
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'acp-fresh-after-reset',
              models: { availableModels: [], currentModelId: 'gemini-4-neon' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        queueMicrotask(() => {
          transport.emitFromAgent({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Fresh session ready.' },
              },
            },
          });
          transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      }
    });
    await client.initialize();

    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    // 1. Resume fails: must report exact Chinese message, preserve persisted ref, and NOT call session/new.
    const failedStream = runtime.stream({
      prompt: 'hello?',
      callScene: 'interactive_chat',
      sessionId: chatSession.id,
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
    });
    const [forClient, forCollect] = failedStream.tee();
    const lockId = 'lock-lost-test';
    assert.equal(acquireSessionLock(chatSession.id, lockId, 'test', 60), true);
    let lostEvents: ParsedSseEvent[] = [];
    try {
      const [events] = await Promise.all([
        readAllSseEvents(forClient),
        collectStreamResponse(forCollect, chatSession.id, lockId, {}, () => {}, { suppressNotifications: true }),
      ]);
      lostEvents = events;
    } finally {
      releaseSessionLock(chatSession.id, lockId);
    }

    const errEv = lostEvents.find((e) => e.type === 'error');
    assert.ok(errEv, 'lost session must emit an error event');
    const parsedErr = parseAntigravitySessionNotFoundPayload(errEv.data);
    assert.ok(parsedErr, 'error payload must be structured ANTIGRAVITY_SESSION_NOT_FOUND');
    assert.equal(parsedErr.code, ANTIGRAVITY_SESSION_NOT_FOUND_CODE);
    assert.equal(parsedErr.userMessage, ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE);
    assert.equal(transport.sent.some((f) => f.method === 'session/new'), false, 'must NOT silently call session/new');
    assert.equal(
      getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token,
      'acp-deleted-externally',
      'must NOT silently clear persisted antigravity_session_id',
    );

    // DB fallback error message should store clean Chinese text (not raw JSON).
    const msgsAfterError = getMessages(chatSession.id).messages;
    assert.equal(msgsAfterError.length, 1);
    assert.ok(msgsAfterError[0].content.includes(ANTIGRAVITY_SESSION_NOT_FOUND_MESSAGE));
    assert.equal(msgsAfterError[0].content.includes('"category"'), false);

    // 2. Reset route enforces rollout gate, busy lock, and runtime ownership.
    __setRuntimeRolloutOverrideForTest('antigravity_runtime', false);
    try {
      const gatedRes = await resetAntigravitySessionRoute(
        new NextRequest(`http://localhost/api/chat/sessions/${chatSession.id}/antigravity-session/reset`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: chatSession.id }) },
      );
      assert.equal(gatedRes.status, 403);
    } finally {
      __setRuntimeRolloutOverrideForTest('antigravity_runtime', null);
    }

    const busyLock = 'lock-busy-check';
    assert.equal(acquireSessionLock(chatSession.id, busyLock, 'test', 60), true);
    try {
      const busyRes = await resetAntigravitySessionRoute(
        new NextRequest(`http://localhost/api/chat/sessions/${chatSession.id}/antigravity-session/reset`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: chatSession.id }) },
      );
      assert.equal(busyRes.status, 409);
    } finally {
      releaseSessionLock(chatSession.id, busyLock);
    }

    // 3. User clicks "开启新的 Antigravity 会话": clears persisted ref + inserts divider marker.
    const resetRes = await resetAntigravitySessionRoute(
      new NextRequest(`http://localhost/api/chat/sessions/${chatSession.id}/antigravity-session/reset`, {
        method: 'POST',
      }),
      { params: Promise.resolve({ id: chatSession.id }) },
    );
    assert.equal(resetRes.status, 200);
    const resetBody = (await resetRes.json()) as { ok: boolean; message: { content: string; role: string } };
    assert.equal(resetBody.ok, true);
    assert.equal(resetBody.message.content, ANTIGRAVITY_NEW_SESSION_MARKER);
    assert.equal(getRuntimeSessionRef(chatSession.id, 'antigravity_runtime'), null);

    // 4. Next turn opens a fresh `session/new`, persists new ID, and sends ONLY the new message (zero old history).
    const freshEvents = await readAllSseEvents(
      runtime.stream({
        prompt: 'start fresh here',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );
    assert.equal(freshEvents.filter((e) => e.type === 'error').length, 0);
    assert.equal(
      freshEvents.filter((e) => e.type === 'text').map((e) => e.data).join(''),
      'Fresh session ready.',
    );
    assert.equal(getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token, 'acp-fresh-after-reset');
    const promptFrame = transport.sent.find((f) => f.method === 'session/prompt');
    assert.deepEqual((promptFrame?.params as { prompt: unknown[] }).prompt, [
      { type: 'text', text: 'start fresh here' },
    ]);
  });

  it('does NOT misclassify -32000 Authentication required on session/resume as session-not-found', async () => {
    const chatSession = createSession(
      'Auth Error Resume Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: 'acp-auth-check' });

    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    transport.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/resume') {
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Authentication required' },
          }),
        );
      }
    });
    await client.initialize();

    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });
    const events = await readAllSseEvents(
      runtime.stream({
        prompt: 'hello',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );

    const errEv = events.find((e) => e.type === 'error');
    assert.ok(errEv);
    assert.equal(parseAntigravitySessionNotFoundPayload(errEv.data), null);
    assert.ok(errEv.data.includes('尚未登录'));
    assert.equal(getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token, 'acp-auth-check');
  });

  it('classifies real agy 1.5.21 nonexistent/deleted resume fixtures as session-not-found while keeping transient/internal RPC errors retryable', async () => {
    // 1. Replay both real captured error fixtures (`resume-nonexistent-session.ndjson`, `resume-deleted-session.ndjson`).
    for (const fixtureName of ['resume-nonexistent-session.ndjson', 'resume-deleted-session.ndjson']) {
      const rows = loadFixture(fixtureName);
      const errFrames = rows
        .filter((r) => r.dir === 'agent->client' && r.frame.error !== undefined)
        .map((r) => r.frame.error as { code: number; message: string });
      assert.ok(errFrames.length > 0, `${fixtureName} must have at least one error frame`);
      for (const err of errFrames) {
        assert.equal(
          isAntigravitySessionNotFoundRpcError(err.code, err.message),
          true,
          `${fixtureName} real error (${err.code}: ${err.message}) must classify as session-not-found`,
        );
      }
    }

    // 2. Generic -32603 internal errors, param errors, unrelated "session ... unknown" errors,
    //    and auth errors MUST NOT trigger session-not-found (no speculative regexes).
    assert.equal(isAntigravitySessionNotFoundRpcError(-32603, 'Internal server error'), false);
    assert.equal(isAntigravitySessionNotFoundRpcError(-32603, 'Upstream request timed out'), false);
    assert.equal(isAntigravitySessionNotFoundRpcError(-32602, 'Invalid params: invalid cwd'), false);
    assert.equal(isAntigravitySessionNotFoundRpcError(-32602, 'Unknown model ID: gemini-bad'), false);
    assert.equal(
      isAntigravitySessionNotFoundRpcError(-32602, 'Failed to set option for session X: unknown option'),
      false,
    );
    assert.equal(
      isAntigravitySessionNotFoundRpcError(-32603, 'Failed to set option for session X: unknown option'),
      false,
    );
    assert.equal(isAntigravitySessionNotFoundRpcError(-32000, 'Authentication required'), false);

    // 3. Runtime end-to-end: a transient `-32603 Internal server error` on `session/resume`
    //    must surface as a normal retryable error (NOT ANTIGRAVITY_SESSION_NOT_FOUND) and allow retry.
    const chatSession = createSession(
      'Transient Resume Error Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: 'acp-transient-1' });

    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    let resumeAttempts = 0;
    transport.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {},
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.21' },
            },
          }),
        );
        return;
      }
      if (msg.method === 'session/resume') {
        resumeAttempts += 1;
        if (resumeAttempts === 1) {
          queueMicrotask(() =>
            transport.emitFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: 'Internal server error: temporary I/O failure' },
            }),
          );
        } else {
          // Second attempt succeeds AND returns a rotated/canonical sessionId to verify DB sync.
          queueMicrotask(() =>
            transport.emitFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'acp-transient-canonical-2',
                models: { availableModels: [], currentModelId: 'gemini-4-neon' },
              },
            }),
          );
        }
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        queueMicrotask(() => {
          transport.emitFromAgent({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RETRY_OK' } },
            },
          });
          transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      }
    });
    await client.initialize();

    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    // Attempt 1: transient -32603 -> plain error, NOT session-not-found, persisted ref intact.
    const attempt1 = await readAllSseEvents(
      runtime.stream({
        prompt: 'try 1',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );
    const err1 = attempt1.find((e) => e.type === 'error');
    assert.ok(err1);
    assert.equal(parseAntigravitySessionNotFoundPayload(err1.data), null, 'transient -32603 must NOT show lost-session banner');
    assert.ok(err1.data.includes('temporary I/O failure'));
    assert.equal(getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token, 'acp-transient-1');

    // Attempt 2: retry succeeds, and DB ref updates to the returned canonical sessionId.
    const attempt2 = await readAllSseEvents(
      runtime.stream({
        prompt: 'try 2',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp',
      }),
    );
    assert.equal(attempt2.filter((e) => e.type === 'error').length, 0);
    assert.equal(attempt2.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'RETRY_OK');
    assert.equal(
      getRuntimeSessionRef(chatSession.id, 'antigravity_runtime')?.token,
      'acp-transient-canonical-2',
      'returned sessionId differing from persisted value must sync back to DB',
    );
  });

  it('replays real resume-different-cwd.ndjson fixture and preserves context across a changed working directory', async () => {
    const rows = loadFixture('resume-different-cwd.ndjson');
    const resumeReq = rows.find((r) => r.dir === 'client->agent' && r.frame.method === 'session/resume');
    const resumeResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === resumeReq?.frame.id);
    const promptReq = rows.find((r) => r.dir === 'client->agent' && r.frame.method === 'session/prompt');
    assert.ok(resumeReq?.frame.params && resumeResp?.frame.result && promptReq);

    const fixtureSid = (resumeReq.frame.params as { sessionId: string }).sessionId;
    const returnedSid = (resumeResp.frame.result as { sessionId?: string }).sessionId;
    assert.equal(returnedSid, fixtureSid, 'real agy 1.5.21 returns the same sessionId on different-cwd resume');

    const chatSession = createSession(
      'Different Cwd Resume Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(chatSession.id);
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: fixtureSid });

    const promptIdx = rows.indexOf(promptReq);
    const afterPrompt = rows.slice(promptIdx + 1).filter((r) => r.dir === 'agent->client');
    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    transport.setOnSend((msg) => {
      if (msg.method === 'initialize') {
        const initResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === 1);
        queueMicrotask(() => transport.emitFromAgent({ ...initResp!.frame, id: msg.id }));
        return;
      }
      if (msg.method === 'session/resume') {
        queueMicrotask(() => transport.emitFromAgent({ ...resumeResp.frame, id: msg.id }));
        return;
      }
      if (msg.method === 'session/prompt') {
        queueMicrotask(() => {
          for (const row of afterPrompt) {
            transport.emitFromAgent(row.frame.id !== undefined ? { ...row.frame, id: msg.id } : row.frame);
          }
        });
      }
    });
    await client.initialize();

    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });
    const events = await readAllSseEvents(
      runtime.stream({
        prompt: 'What code word did I ask you to remember?',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        workingDirectory: '/tmp/other-project-dir',
      }),
    );

    assert.equal(events.filter((e) => e.type === 'error').length, 0);
    const reply = events.filter((e) => e.type === 'text').map((e) => e.data).join('');
    assert.ok(reply.toLowerCase().includes('walnut'));
    const sentResume = transport.sent.find((f) => f.method === 'session/resume');
    assert.equal((sentResume?.params as { cwd: string }).cwd, '/tmp/other-project-dir');
  });

  it('deleting a CodePilot Antigravity chat only deletes local DB state and never touches agy', async () => {
    const chatSession = createSession(
      'Delete Local Only Chat',
      'gemini-4-neon',
      '',
      '/tmp',
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    setRuntimeSessionRef(chatSession.id, { runtimeId: 'antigravity_runtime', token: 'acp-external-keep' });

    // With ANTIGRAVITY_DISABLED=1, any accidental spawn of `agy` would fail/be blocked.
    const res = await deleteSessionRoute(
      new NextRequest(`http://localhost/api/chat/sessions/${chatSession.id}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: chatSession.id }) },
    );
    assert.equal(res.status, 200);
    assert.equal(getSession(chatSession.id), undefined);
  });

  it('migrates a legacy pre-Phase-4 SQLite database additively without deleting existing rows', () => {
    const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-agy-legacy-'));
    const dbPath = path.join(legacyDir, 'codepilot.db');
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New Chat',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        model TEXT NOT NULL DEFAULT '',
        system_prompt TEXT NOT NULL DEFAULT '',
        working_directory TEXT NOT NULL DEFAULT '',
        sdk_session_id TEXT NOT NULL DEFAULT ''
      );
    `);
    raw
      .prepare("INSERT INTO chat_sessions (id, title, sdk_session_id) VALUES ('legacy-row-1', 'Existing Chat', 'sdk-legacy')")
      .run();
    raw.close();

    const prevDir = process.env.CLAUDE_GUI_DATA_DIR;
    try {
      process.env.CLAUDE_GUI_DATA_DIR = legacyDir;
      /* eslint-disable @typescript-eslint/no-require-imports */
      const dbModulePath = require.resolve('../../lib/db');
      const existingDb = require(dbModulePath) as typeof import('../../lib/db');
      existingDb.closeDb();
      delete require.cache[dbModulePath];

      const migratedDb = require(dbModulePath) as typeof import('../../lib/db');
      const row = migratedDb.getSession('legacy-row-1');
      assert.ok(row, 'existing chat_sessions row must be preserved');
      assert.equal(row.title, 'Existing Chat');
      assert.equal(row.sdk_session_id, 'sdk-legacy');
      assert.equal(row.antigravity_session_id, '', 'additive column must default to empty string');

      // Writing antigravity_session_id works and re-opening is idempotent.
      migratedDb.updateAntigravitySessionId('legacy-row-1', 'acp-after-upgrade');
      assert.equal(migratedDb.getSession('legacy-row-1')?.antigravity_session_id, 'acp-after-upgrade');
      migratedDb.closeDb();

      delete require.cache[dbModulePath];
      const reopened = require(dbModulePath) as typeof import('../../lib/db');
      assert.equal(reopened.getSession('legacy-row-1')?.antigravity_session_id, 'acp-after-upgrade');
      assert.equal(reopened.getSession('legacy-row-1')?.sdk_session_id, 'sdk-legacy');
      reopened.closeDb();
      delete require.cache[dbModulePath];
      /* eslint-enable @typescript-eslint/no-require-imports */
    } finally {
      if (prevDir === undefined) delete process.env.CLAUDE_GUI_DATA_DIR;
      else process.env.CLAUDE_GUI_DATA_DIR = prevDir;
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }
  });
});
