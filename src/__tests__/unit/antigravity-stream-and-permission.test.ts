/**
 * Phase 3 offline contract & behavioral tests for Antigravity Runtime:
 * - Event mapping against real `agy` 1.5.21 captured fixtures (text, thinking,
 *   tools, diff, file_changed, usage_update, prompt token usage without cost,
 *   title update preserving manual titles, unknown_item fallback, silent
 *   available_commands_update)
 * - Permission bridge end-to-end (allow, deny with explicit "已拒绝，本轮结束。",
 *   cancel during pending permission without replying to `agy`, no fake
 *   "Allow for session" suggestions)
 * - Attachment mapping (image, resource_link, audio rejection)
 * - Four permission levels + in-place set_mode + bidirectional cross-process
 *   resume/close + mid-turn switch guard
 * - Concurrent multi-session isolation on one `AntigravityAcpClient`
 * - Zero prompt/MCP injection counter-example & route/capability integration
 *
 * Runs completely offline with CODEX_DISABLED=1 and ANTIGRAVITY_DISABLED=1;
 * NEVER spawns real `agy`.
 */

import '../db-isolation.setup';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  AntigravityAcpClient,
  type AntigravityAcpTransport,
} from '@/lib/antigravity/acp-client';
import {
  ANTIGRAVITY_PERMISSION_DENIED_TURN_NOTICE,
  createAntigravityMapperState,
  mapAcpUsageToTokenUsage,
  mapAntigravitySessionUpdate,
} from '@/lib/antigravity/event-mapper';
import {
  AntigravityUnsupportedAttachmentError,
  buildAntigravityPromptBlocks,
} from '@/lib/antigravity/attachments';
import {
  resolveAntigravityPermissionTarget,
  transitionAntigravitySessionPermission,
  type AntigravityModeSwitchClient,
} from '@/lib/antigravity/permission-mode';
import {
  ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
  getAntigravitySessionConfigOptions,
  invalidateAntigravityModelsCache,
  parseAntigravityModelSelection,
} from '@/lib/antigravity/models';
import { createModel, getNativeTransportAvailability } from '@/lib/ai-provider';
import { toAiSdkConfig } from '@/lib/provider-resolver';
import { ProviderTransportError } from '@/lib/provider-transport-error';
import { inferTransport } from '@/lib/provider-transport';
import { filterSupportedAcpPermissionOptions } from '@/lib/antigravity/permission-options';
import {
  createAntigravityRuntime,
  type AntigravityLiveSessionState,
} from '@/lib/antigravity/runtime';
import type { AcpJsonRpcMessage, AcpSessionOpenResult, AcpSessionUpdate } from '@/lib/antigravity/types';
import {
  createSession,
  deleteSession,
  getPermissionRequest,
  getSession,
  updateSessionTitle,
} from '@/lib/db';
import { resolvePendingPermission } from '@/lib/permission-registry';
import { resolveProfileAutoReviewSupport } from '@/lib/permission/profile';
import { resolveChatMessageRoute } from '@/lib/chat-message-route';
import { attachNormalizedTurnUsage } from '@/lib/runtime/turn-usage';
import { GET as getPermissionCapabilityRoute } from '@/app/api/chat/permission-capability/route';

const FIXTURE_DIR = path.resolve(__dirname, '../fixtures/antigravity-acp');

interface FixtureRow {
  t: number;
  dir: 'client->agent' | 'agent->client';
  frame: AcpJsonRpcMessage & Record<string, unknown>;
}

function loadFixture(name: string): FixtureRow[] {
  return fs
    .readFileSync(path.join(FIXTURE_DIR, name), 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FixtureRow);
}

/**
 * Deterministic in-memory transport driven by a real captured fixture or
 * scripted responses. Captures every outgoing client->agent JSON-RPC frame
 * for exact assertions.
 */
class ScriptedAcpTransport implements AntigravityAcpTransport {
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly handlers = new Set<(line: string) => void>();
  private readonly closeHandlers = new Set<(reason?: Error) => void>();
  private closed = false;
  private onSendHook?: (msg: Record<string, unknown>) => void;

  setOnSend(hook: (msg: Record<string, unknown>) => void): void {
    this.onSendHook = hook;
  }

  send(line: string): void {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    this.sent.push(parsed);
    this.onSendHook?.(parsed);
  }

  emitFromAgent(frame: Record<string, unknown>): void {
    const line = JSON.stringify(frame);
    for (const h of this.handlers) h(line);
  }

  onMessage(handler: (line: string) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  onClose(handler: (reason?: Error) => void): () => void {
    if (this.closed) {
      handler();
      return () => {};
    }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const h of this.closeHandlers) h();
    this.closeHandlers.clear();
  }
}

/**
 * Create a fixture-backed initialized `AntigravityAcpClient` that answers
 * `initialize`, `session/new`, `session/prompt`, and `session/cancel` using
 * the exact frames recorded in `fixtureName`.
 */
async function createFixtureBackedClient(
  fixtureName: string,
  opts?: {
    onPermissionSent?: (permissionMsg: Record<string, unknown>) => void;
    onCancelReceived?: (
      transport: ScriptedAcpTransport,
      promptRequestId: number,
      cancelFrame: Record<string, unknown>,
    ) => void;
  },
): Promise<{ client: AntigravityAcpClient; transport: ScriptedAcpTransport; sessionId: string }> {
  const rows = loadFixture(fixtureName);
  const transport = new ScriptedAcpTransport();
  const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });

  const initResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === 1)?.frame;
  const openResp = rows.find((r) => r.dir === 'agent->client' && r.frame.id === 2)?.frame;
  const promptReqIdx = rows.findIndex(
    (r) => r.dir === 'client->agent' && r.frame.method === 'session/prompt',
  );
  const promptRespIdx = rows.findIndex(
    (r) => r.dir === 'agent->client' && r.frame.id === 3,
  );
  assert.ok(initResp && openResp && promptReqIdx >= 0 && promptRespIdx > promptReqIdx);

  const fixtureSessionId = (openResp.result as AcpSessionOpenResult).sessionId;
  const turnAgentFrames = rows
    .slice(promptReqIdx + 1, promptRespIdx + 1)
    .filter((r) => r.dir === 'agent->client')
    .map((r) => r.frame);

  let turnIdx = 0;
  let activePromptRpcId: number | null = null;

  const pumpTurnFrames = () => {
    while (turnIdx < turnAgentFrames.length) {
      const frame = turnAgentFrames[turnIdx++];
      if (frame.id === 3 && activePromptRpcId !== null) {
        transport.emitFromAgent({ ...frame, id: activePromptRpcId });
        return;
      }
      transport.emitFromAgent(frame);
      if (frame.method === 'session/request_permission') {
        opts?.onPermissionSent?.(frame);
        // Pause until the client replies (or cancels).
        return;
      }
    }
  };

  transport.setOnSend((msg) => {
    if (msg.method === 'initialize') {
      queueMicrotask(() => transport.emitFromAgent({ ...initResp, id: msg.id }));
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume') {
      queueMicrotask(() => transport.emitFromAgent({ ...openResp, id: msg.id }));
      return;
    }
    if (msg.method === 'session/set_mode') {
      queueMicrotask(() => transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: {} }));
      return;
    }
    if (msg.method === 'session/prompt') {
      activePromptRpcId = msg.id as number;
      queueMicrotask(() => pumpTurnFrames());
      return;
    }
    if (msg.method === 'session/cancel') {
      if (opts?.onCancelReceived && activePromptRpcId !== null) {
        opts.onCancelReceived(transport, activePromptRpcId, msg);
      } else {
        queueMicrotask(() => pumpTurnFrames());
      }
      return;
    }
    // Client response to server-originated `session/request_permission`.
    if (msg.id !== undefined && msg.method === undefined) {
      queueMicrotask(() => pumpTurnFrames());
    }
  });

  await client.initialize();
  return { client, transport, sessionId: fixtureSessionId };
}

interface ParsedSseEvent {
  type: string;
  data: string;
}

async function readAllSseEvents(stream: ReadableStream<string>): Promise<ParsedSseEvent[]> {
  const reader = stream.getReader();
  const events: ParsedSseEvent[] = [];
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += value;
    const parts = buffer.split('\n\n');
    buffer = parts.pop() ?? '';
    for (const chunk of parts) {
      const line = chunk.trim();
      if (!line.startsWith('data: ')) continue;
      events.push(JSON.parse(line.slice(6)) as ParsedSseEvent);
    }
  }
  return events;
}

describe('Phase 3 — Event mapper & usage normalization against real fixtures', () => {
  it('maps text-turn.ndjson updates and omits cost while preserving real usage counters', () => {
    const rows = loadFixture('text-turn.ndjson');
    const state = createAntigravityMapperState();
    const mapped = rows
      .filter((r) => r.dir === 'agent->client' && r.frame.method === 'session/update')
      .flatMap((r) =>
        mapAntigravitySessionUpdate(
          'chat-1',
          (r.frame.params as { update: AcpSessionUpdate }).update,
          state,
        ),
      );

    const texts = mapped
      .filter((m) => m.kind === 'runtime' && m.event.type === 'assistant_delta')
      .map((m) => (m.kind === 'runtime' && m.event.type === 'assistant_delta' ? m.event.text : ''))
      .join('');
    assert.equal(texts, 'apple');

    const usages = mapped.filter((m) => m.kind === 'runtime' && m.event.type === 'usage_updated');
    assert.ok(usages.length >= 1);
    assert.equal(state.lastContextSize, 1048576);
    assert.ok((state.lastContextUsed ?? 0) > 0);

    const titleEvents = mapped.filter((m) => m.kind === 'session_title');
    assert.ok(titleEvents.length >= 1);

    const commandsEvents = mapped.filter((m) => m.kind === 'available_commands');
    assert.equal(commandsEvents.length, 1);

    // Check real usage from tool-permission-allow.ndjson: inputTokens + cachedReadTokens + outputTokens === totalTokens.
    const allowRows = loadFixture('tool-permission-allow.ndjson');
    const allowPromptResult = allowRows.find((r) => r.dir === 'agent->client' && r.frame.id === 3)?.frame.result as {
      usage?: { inputTokens: number; outputTokens: number; cachedReadTokens: number; cachedWriteTokens: number };
    };
    const tokenUsage = mapAcpUsageToTokenUsage(allowPromptResult.usage, 1048576);
    assert.ok(tokenUsage);
    assert.equal(tokenUsage.input_tokens, 20214);
    assert.equal(tokenUsage.output_tokens, 365);
    assert.equal(tokenUsage.cache_read_input_tokens, 27515);
    assert.equal(tokenUsage.cache_creation_input_tokens, 0);
    assert.equal(tokenUsage.cost_usd, undefined, 'Antigravity must never fabricate cost_usd');

    const normalized = attachNormalizedTurnUsage(tokenUsage, {
      runtimeId: 'antigravity_runtime',
      providerInstanceId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      modelId: 'gemini-4-neon',
    }).normalized;
    assert.ok(normalized);
    assert.equal(normalized.uncachedInputTokens, 20214);
    assert.equal(normalized.cacheReadInputTokens, 27515);
    assert.equal(normalized.cacheWriteInputTokens, 0);
    assert.equal(normalized.outputTokens, 365);
    assert.equal(normalized.costUsd, undefined);
  });

  it('routes unrecognized sessionUpdate payloads to unknown_item instead of dropping them', () => {
    const state = createAntigravityMapperState();
    const mapped = mapAntigravitySessionUpdate(
      'chat-unknown',
      { sessionUpdate: 'future_experimental_event', foo: 'bar' },
      state,
    );
    assert.equal(mapped.length, 1);
    assert.equal(mapped[0].kind, 'runtime');
    if (mapped[0].kind === 'runtime') {
      assert.equal(mapped[0].event.type, 'unknown_item');
      if (mapped[0].event.type === 'unknown_item') {
        assert.equal(mapped[0].event.sourceType, 'future_experimental_event');
      }
    }
  });
});

describe('Phase 3 — AntigravityRuntime end-to-end streaming, permissions, title, and cancellation', () => {
  const createdSessionIds: string[] = [];

  beforeEach(() => {
    invalidateAntigravityModelsCache();
  });

  afterEach(() => {
    for (const id of createdSessionIds.splice(0)) {
      try { deleteSession(id); } catch { /* ignore */ }
    }
  });

  it('replays tool-permission-allow.ndjson: persists permissions, exposes diff, omits Allow-for-session, and updates title without overwriting manual titles', async () => {
    const chatSession = createSession(undefined, 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatSession.id);

    const { client, transport, sessionId: acpSid } = await createFixtureBackedClient(
      'tool-permission-allow.ndjson',
    );
    const liveSessions = new Map<string, AntigravityLiveSessionState>();
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions,
    });

    const stream = runtime.stream({
      prompt: 'Create hello.txt and run cat hello.txt',
      callScene: 'interactive_chat',
      sessionId: chatSession.id,
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
      // Compliance counter-example: systemPrompt and mcpServers MUST be ignored.
      systemPrompt: 'FORBIDDEN_CODEPILOT_SYSTEM_PROMPT',
      mcpServers: { forbidden_mcp: { command: 'node', args: ['bad.js'] } },
    });

    const reader = stream.getReader();
    const events: ParsedSseEvent[] = [];
    const seenPermEvents: Array<Record<string, unknown>> = [];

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
        const ev = JSON.parse(line.slice(6)) as ParsedSseEvent;
        events.push(ev);
        if (ev.type === 'permission_request') {
          const perm = JSON.parse(ev.data) as Record<string, unknown>;
          seenPermEvents.push(perm);
          const reqId = perm.permissionRequestId as string;
          assert.equal(perm.suggestions, undefined, 'agy has no Allow-for-session option');
          assert.ok(Array.isArray(perm.acpOptions) && perm.acpOptions.length === 2);
          const dbRow = getPermissionRequest(reqId);
          assert.ok(dbRow, 'permission_requests DB row must be created');
          assert.equal(dbRow.status, 'pending');
          resolvePendingPermission(reqId, { behavior: 'allow' });
        }
      }
    }

    assert.equal(seenPermEvents.length, 2);
    assert.equal(seenPermEvents[0].toolName, 'Write');
    assert.equal((seenPermEvents[0].toolInput as Record<string, unknown>).content, 'hello from probe');
    assert.equal(seenPermEvents[1].toolName, 'Bash');
    assert.equal((seenPermEvents[1].toolInput as Record<string, unknown>).command, 'cat hello.txt');

    // Verify exact ACP wire responses used server optionId 'allow' and zero injected prompts.
    const promptSent = transport.sent.find((f) => f.method === 'session/prompt');
    assert.ok(promptSent);
    assert.deepEqual((promptSent.params as { prompt: unknown }).prompt, [
      { type: 'text', text: 'Create hello.txt and run cat hello.txt' },
    ]);
    assert.equal(JSON.stringify(transport.sent).includes('FORBIDDEN_CODEPILOT_SYSTEM_PROMPT'), false);
    assert.equal(JSON.stringify(transport.sent).includes('forbidden_mcp'), false);

    const permReplies = transport.sent.filter((f) => f.id === '1' || f.id === '2');
    assert.equal(permReplies.length, 2);
    for (const reply of permReplies) {
      assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: 'allow' } });
    }

    // Verify diff/file_changed/tool_use/tool_result/text/result SSE events.
    assert.ok(events.some((e) => e.type === 'file_changed'));
    assert.ok(events.some((e) => e.type === 'tool_use'));
    assert.ok(events.some((e) => e.type === 'tool_result'));
    assert.ok(events.some((e) => e.type === 'context_usage'));
    const resultEv = events.find((e) => e.type === 'result');
    assert.ok(resultEv);
    const resultPayload = JSON.parse(resultEv.data) as { finish_reason: string; usage?: { cost_usd?: number } };
    assert.equal(resultPayload.finish_reason, 'end_turn');
    assert.equal(resultPayload.usage?.cost_usd, undefined);

    // Title from `session_info_update` updated the placeholder session title.
    assert.equal(getSession(chatSession.id)?.title, 'Create And Read Hello.txt');
    // Once user manually renames the session, a subsequent `session_info_update` must NOT overwrite it.
    updateSessionTitle(chatSession.id, 'My Manual Title', 'manual');
    const updatedAfterManual = updateSessionTitle(chatSession.id, 'Overwrite Attempt', 'generated', {
      expectOrigin: ['placeholder', 'fallback', 'generated'],
    });
    assert.equal(updatedAfterManual, false);
    assert.equal(getSession(chatSession.id)?.title, 'My Manual Title');
    assert.equal(liveSessions.get(chatSession.id)?.acpSessionId, acpSid);
  });

  it('replays tool-permission-deny.ndjson: denies write_file and emits "已拒绝，本轮结束。" instead of error or empty reply', async () => {
    const chatSession = createSession('New Chat', 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatSession.id);

    const { client, transport } = await createFixtureBackedClient('tool-permission-deny.ndjson');
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    const stream = runtime.stream({
      prompt: 'Create hello.txt',
      callScene: 'interactive_chat',
      sessionId: chatSession.id,
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
    });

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
        const ev = JSON.parse(line.slice(6)) as ParsedSseEvent;
        events.push(ev);
        if (ev.type === 'permission_request') {
          const perm = JSON.parse(ev.data) as { permissionRequestId: string };
          resolvePendingPermission(perm.permissionRequestId, {
            behavior: 'deny',
            message: 'User denied',
          });
        }
      }
    }

    const denyReply = transport.sent.find((f) => f.id === '1');
    assert.deepEqual(denyReply?.result, { outcome: { outcome: 'selected', optionId: 'deny' } });

    const errorEvents = events.filter((e) => e.type === 'error');
    assert.equal(errorEvents.length, 0, 'denial must not surface as a stream error');

    const textCombined = events.filter((e) => e.type === 'text').map((e) => e.data).join('');
    assert.equal(textCombined, ANTIGRAVITY_PERMISSION_DENIED_TURN_NOTICE);

    const toolResultEv = events.find((e) => e.type === 'tool_result');
    assert.ok(toolResultEv);
    assert.equal((JSON.parse(toolResultEv.data) as { is_error?: boolean }).is_error, true);
  });

  it('replays cancel-during-permission.ndjson: sends session/cancel, marks pending permission aborted locally, and does NOT reply to permission RPC', async () => {
    const chatSession = createSession('New Chat', 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatSession.id);

    const { client, transport } = await createFixtureBackedClient('cancel-during-permission.ndjson');
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    const stream = runtime.stream({
      prompt: 'Run echo cancel_probe',
      callScene: 'interactive_chat',
      sessionId: chatSession.id,
      providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      model: 'gemini-4-neon',
      workingDirectory: '/tmp',
    });

    const reader = stream.getReader();
    const events: ParsedSseEvent[] = [];
    let pendingPermId = '';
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
        const ev = JSON.parse(line.slice(6)) as ParsedSseEvent;
        events.push(ev);
        if (ev.type === 'permission_request') {
          pendingPermId = (JSON.parse(ev.data) as { permissionRequestId: string }).permissionRequestId;
          // User hits Stop while permission is pending.
          runtime.interrupt(chatSession.id);
        }
      }
    }

    assert.ok(pendingPermId);
    assert.equal(getPermissionRequest(pendingPermId)?.status, 'aborted');
    assert.ok(
      transport.sent.some((f) => f.method === 'session/cancel'),
      'interrupt must emit session/cancel notification',
    );
    assert.equal(
      transport.sent.some((f) => f.id === '1' && f.method === undefined),
      false,
      'cancelled pending permission must NOT send a response back to agy',
    );
    const resultEv = events.find((e) => e.type === 'result');
    assert.ok(resultEv);
    assert.equal((JSON.parse(resultEv.data) as { finish_reason: string }).finish_reason, 'interrupted');
  });

  it('isolates concurrent chats sharing one AntigravityAcpClient without cross-talk', async () => {
    const chatA = createSession('Chat A', 'gemini-4-neon', '', '/tmp', 'code');
    const chatB = createSession('Chat B', 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatA.id, chatB.id);

    const transport = new ScriptedAcpTransport();
    const client = new AntigravityAcpClient(transport, { version: '0.69.0', requestTimeoutMs: 5_000 });
    let nextSid = 0;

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
      if (msg.method === 'session/new') {
        const sid = ++nextSid === 1 ? 'acp-sid-A' : 'acp-sid-B';
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: sid },
          }),
        );
        return;
      }
      if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
        queueMicrotask(() =>
          transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: {} }),
        );
        return;
      }
      if (msg.method === 'session/prompt') {
        const sid = (msg.params as { sessionId: string }).sessionId;
        const promptId = msg.id;
        queueMicrotask(() => {
          transport.emitFromAgent({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: sid === 'acp-sid-A' ? 'ALPHA' : 'BETA' },
              },
            },
          });
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: promptId,
            result: { stopReason: 'end_turn' },
          });
        });
      }
    });

    await client.initialize();
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    const [eventsA, eventsB] = await Promise.all([
      readAllSseEvents(
        runtime.stream({
          prompt: 'say A',
          callScene: 'interactive_chat',
          sessionId: chatA.id,
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          model: 'gemini-4-neon',
          workingDirectory: '/tmp',
        }),
      ),
      readAllSseEvents(
        runtime.stream({
          prompt: 'say B',
          callScene: 'interactive_chat',
          sessionId: chatB.id,
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          model: 'gemini-4-neon',
          workingDirectory: '/tmp',
        }),
      ),
    ]);

    assert.equal(eventsA.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'ALPHA');
    assert.equal(eventsB.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'BETA');
  });

  it('recovers cleanly after process idle-recycle or crash instead of sticking on a dead sessionId', async () => {
    const chatSession = createSession(undefined, 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatSession.id);

    const makeClient = async (sid: string, replyText: string) => {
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
        if (msg.method === 'session/new') {
          queueMicrotask(() =>
            transport.emitFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: sid, models: { availableModels: [], currentModelId: 'gemini-4-neon-high' } },
            }),
          );
          return;
        }
        if (msg.method === 'session/resume') {
          const resumeSid = (msg.params as { sessionId: string }).sessionId;
          queueMicrotask(() =>
            transport.emitFromAgent({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: resumeSid, models: { availableModels: [], currentModelId: 'gemini-4-neon-high' } },
            }),
          );
          return;
        }
        if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
          queueMicrotask(() => transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: {} }));
          return;
        }
        if (msg.method === 'session/prompt') {
          const promptSid = (msg.params as { sessionId: string }).sessionId;
          queueMicrotask(() => {
            if (promptSid !== sid && !transport.sent.some((f) => f.method === 'session/resume' && (f.params as { sessionId?: string })?.sessionId === promptSid)) {
              transport.emitFromAgent({
                jsonrpc: '2.0',
                id: msg.id,
                error: { code: -32602, message: `Unknown sessionId ${promptSid}` },
              });
              return;
            }
            transport.emitFromAgent({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: promptSid,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
              },
            });
            transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        }
      });
      await client.initialize();
      return { client, transport };
    };

    const first = await makeClient('acp-old-proc-1', 'FIRST_OK');
    const second = await makeClient('acp-new-proc-2', 'SECOND_OK');
    let activeClient = first.client;
    const liveSessions = new Map<string, AntigravityLiveSessionState>();
    const runtime = createAntigravityRuntime({
      getClient: async () => activeClient,
      isAvailable: () => true,
      liveSessions,
    });

    const turn1 = await readAllSseEvents(
      runtime.stream({
        prompt: 'hello 1',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon-high',
        workingDirectory: '/tmp',
      }),
    );
    assert.equal(turn1.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'FIRST_OK');
    assert.equal(liveSessions.has(chatSession.id), true);

    // Simulate idle recycle / process crash closing the first ACP client.
    await first.transport.close();
    assert.equal(liveSessions.has(chatSession.id), false, 'onClose must drop stale live session');
    activeClient = second.client;

    const turn2 = await readAllSseEvents(
      runtime.stream({
        prompt: 'hello 2',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon-high',
        workingDirectory: '/tmp',
      }),
    );
    assert.equal(turn2.filter((e) => e.type === 'error').length, 0);
    assert.equal(turn2.filter((e) => e.type === 'text').map((e) => e.data).join(''), 'SECOND_OK');
    assert.ok(second.transport.sent.some((f) => f.method === 'session/resume'));
    assert.equal(second.transport.sent.some((f) => f.method === 'session/new'), false);
    assert.equal(liveSessions.get(chatSession.id)?.acpSessionId, 'acp-old-proc-1');
  });

  it('unifies model + effort via set_config_option, refreshes configOptions synchronously, clears stale cache on set_model fallback, and fails fast when cwd is missing', async () => {
    const chatSession = createSession(undefined, 'gemini-4-neon', '', '/tmp', 'code');
    createdSessionIds.push(chatSession.id);

    const handshake = loadFixture('handshake.ndjson');
    const openResult = handshake.find((r) => r.dir === 'agent->client' && r.frame.id === 2)?.frame
      .result as AcpSessionOpenResult;

    // Pure parser checks: splits thought_level variants without mis-splitting orchestrator-neon.
    assert.deepEqual(parseAntigravityModelSelection('gemini-4-neon-low', openResult.configOptions), {
      requestedModelId: 'gemini-4-neon-low',
      baseModelId: 'gemini-4-neon',
      variantThoughtLevel: 'low',
      isExactBaseModel: false,
    });
    assert.deepEqual(
      parseAntigravityModelSelection('gemini-pro-orchestrator-neon', openResult.configOptions),
      {
        requestedModelId: 'gemini-pro-orchestrator-neon',
        baseModelId: 'gemini-pro-orchestrator-neon',
        isExactBaseModel: true,
      },
    );

    let currentConfig = structuredClone(openResult.configOptions!);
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
      if (msg.method === 'session/new') {
        queueMicrotask(() => transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: openResult }));
        return;
      }
      if (msg.method === 'session/set_config_option') {
        const { configId, value } = msg.params as { configId: string; value: string };
        currentConfig = currentConfig.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        );
        queueMicrotask(() =>
          transport.emitFromAgent({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: structuredClone(currentConfig) },
          }),
        );
        return;
      }
      if (msg.method === 'session/set_model') {
        queueMicrotask(() => transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: {} }));
        return;
      }
      if (msg.method === 'session/prompt') {
        queueMicrotask(() =>
          transport.emitFromAgent({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }),
        );
      }
    });
    await client.initialize();

    const liveSessions = new Map<string, AntigravityLiveSessionState>();
    const runtime = createAntigravityRuntime({
      getClient: async () => client,
      isAvailable: () => true,
      liveSessions,
    });

    // Missing workingDirectory must fail closed instead of falling back to process.cwd().
    const noCwdEvents = await readAllSseEvents(
      runtime.stream({
        prompt: 'hello',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon-low',
        workingDirectory: '',
      }),
    );
    assert.ok(noCwdEvents.some((e) => e.type === 'error' && e.data.includes('工作目录')));
    assert.equal(transport.sent.some((f) => f.method === 'session/new'), false);

    // 1. Legacy variant `gemini-4-neon-low` uses set_config_option('thought_level', 'low') and refreshes configOptions.
    await readAllSseEvents(
      runtime.stream({
        prompt: 'hello low',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon-low',
        workingDirectory: '/tmp',
      }),
    );
    const setConfigCalls1 = transport.sent.filter((f) => f.method === 'session/set_config_option');
    assert.equal(setConfigCalls1.length, 1);
    assert.deepEqual(setConfigCalls1[0].params, {
      sessionId: openResult.sessionId,
      configId: 'thought_level',
      value: 'low',
    });
    assert.equal(
      liveSessions.get(chatSession.id)?.configOptions.find((o) => o.id === 'thought_level')?.currentValue,
      'low',
    );
    assert.equal(transport.sent.some((f) => f.method === 'session/set_model'), false);

    // 2. Explicit composer `effort: 'high'` takes precedence over legacy variant suffix `gemini-4-neon-low` (no dual-control fight).
    await readAllSseEvents(
      runtime.stream({
        prompt: 'override to high',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon-low',
        effort: 'high',
        workingDirectory: '/tmp',
      }),
    );
    const setConfigCalls2 = transport.sent.filter((f) => f.method === 'session/set_config_option');
    assert.equal(setConfigCalls2.length, 2);
    assert.deepEqual(setConfigCalls2[1].params, {
      sessionId: openResult.sessionId,
      configId: 'thought_level',
      value: 'high',
    });
    assert.equal(
      liveSessions.get(chatSession.id)?.configOptions.find((o) => o.id === 'thought_level')?.currentValue,
      'high',
    );

    // 3. Switching to a model outside configOptions falls back to session/set_model and clears stale configOptions.
    await readAllSseEvents(
      runtime.stream({
        prompt: 'fallback model',
        callScene: 'interactive_chat',
        sessionId: chatSession.id,
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-9-experimental',
        workingDirectory: '/tmp',
      }),
    );
    const setModelFrame = transport.sent.find((f) => f.method === 'session/set_model');
    assert.ok(setModelFrame);
    assert.equal((setModelFrame.params as { modelId: string }).modelId, 'gemini-9-experimental');
    assert.deepEqual(liveSessions.get(chatSession.id)?.configOptions, []);
    assert.equal(getAntigravitySessionConfigOptions(chatSession.id), null);
  });

  it('rejects _antigravityAccount virtual provider in native HTTP transport builders (fail-closed)', () => {
    const resolved = resolveChatMessageRoute(
      {
        provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        requestProviderId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        requestModel: 'gemini-4-neon',
      },
      'antigravity_runtime',
    );
    assert.ok(resolved);
    const availability = getNativeTransportAvailability(
      resolved,
      toAiSdkConfig(resolved, 'gemini-4-neon'),
    );
    assert.equal(availability.available, false);
    if (!availability.available) {
      assert.equal(availability.code, 'PROVIDER_TRANSPORT_UNSUPPORTED');
    }
    assert.throws(
      () => inferTransport(resolved),
      /Antigravity Account runs strictly via Antigravity ACP runtime/,
    );
    assert.throws(
      () =>
        createModel({
          callScene: 'interactive_chat',
          resolvedProvider: resolved,
          model: 'gemini-4-neon',
        }),
      (err: unknown) =>
        err instanceof ProviderTransportError && err.code === 'PROVIDER_TRANSPORT_UNSUPPORTED',
    );
  });

  it('hides unsupported ACP permission option kinds (e.g. allow_always) instead of mapping them to deny', () => {
    const filtered = filterSupportedAcpPermissionOptions([
      { optionId: 'allow', name: 'Allow Once', kind: 'allow_once' },
      { optionId: 'always', name: 'Always Allow', kind: 'allow_always' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ]);
    assert.deepEqual(filtered, [
      { optionId: 'allow', name: 'Allow Once', kind: 'allow_once', decision: 'allow' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once', decision: 'deny' },
    ]);
  });
});

describe('Phase 3 — Attachments, permission mode mapping, cross-process switching, and route gates', () => {
  it('maps image to image block, files to resource_link, and rejects audio attachments', () => {
    const blocks = buildAntigravityPromptBlocks('inspect these', [
      {
        id: 'img-1',
        name: 'pixel.png',
        type: 'image/png',
        size: 68,
        data: 'data:image/png;base64,iVBORw0KGgo=',
      },
      {
        id: 'file-1',
        name: 'notes.txt',
        type: 'text/plain',
        size: 24,
        data: '',
        filePath: '/tmp/notes.txt',
      },
    ]);

    assert.deepEqual(blocks, [
      { type: 'text', text: 'inspect these' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
      { type: 'resource_link', uri: 'file:///tmp/notes.txt', name: 'notes.txt', mimeType: 'text/plain' },
    ]);

    assert.throws(
      () =>
        buildAntigravityPromptBlocks('listen', [
          { id: 'aud-1', name: 'voice.mp3', type: 'audio/mpeg', size: 128, data: 'AAAA' },
        ]),
      AntigravityUnsupportedAttachmentError,
    );
  });

  it('maps all 4 permission tiers accurately and enforces plan precedence over full_access', () => {
    assert.deepEqual(
      resolveAntigravityPermissionTarget({ mode: 'code', permissionProfile: 'default' }),
      { profile: 'plain', acpMode: 'default' },
    );
    assert.deepEqual(
      resolveAntigravityPermissionTarget({ mode: 'code', permissionProfile: 'auto_review' }),
      { profile: 'plain', acpMode: 'auto' },
    );
    assert.deepEqual(
      resolveAntigravityPermissionTarget({ mode: 'plan', permissionProfile: 'full_access' }),
      { profile: 'plain', acpMode: 'plan' },
    );
    assert.deepEqual(
      resolveAntigravityPermissionTarget({ mode: 'code', permissionProfile: 'full_access' }),
      { profile: 'skip_permissions', acpMode: 'default' },
    );
  });

  it('switches plain modes via set_mode, switches into/out of full_access via resume+close, and blocks mid-turn switches', async () => {
    const ops: string[] = [];
    const makeMockClient = (label: string): AntigravityModeSwitchClient => ({
      async resumeSession(sessionId, cwd) {
        ops.push(`${label}:resume:${sessionId}:${cwd}`);
        return { sessionId };
      },
      async closeSession(sessionId) {
        ops.push(`${label}:close:${sessionId}`);
      },
      async setMode(sessionId, modeId) {
        ops.push(`${label}:setMode:${sessionId}:${modeId}`);
      },
    });
    const plain = makeMockClient('plain');
    const skip = makeMockClient('skip');
    const getClient = async (profile: 'plain' | 'skip_permissions') =>
      profile === 'plain' ? plain : skip;

    // 1. Mid-turn switch is rejected.
    await assert.rejects(
      () =>
        transitionAntigravitySessionPermission({
          current: {
            acpSessionId: 'sid-1',
            cwd: '/tmp',
            profile: 'plain',
            acpMode: 'default',
            activeTurn: true,
          },
          target: { profile: 'plain', acpMode: 'auto' },
          getClient,
        }),
      /in progress/i,
    );

    // 2. Plain default -> auto uses in-place setMode (no process swap).
    const r1 = await transitionAntigravitySessionPermission({
      current: {
        acpSessionId: 'sid-1',
        cwd: '/tmp',
        profile: 'plain',
        acpMode: 'default',
        activeTurn: false,
      },
      target: { profile: 'plain', acpMode: 'auto' },
      getClient,
    });
    assert.equal(r1.switchedProcess, false);
    assert.deepEqual(ops, ['plain:setMode:sid-1:auto']);

    // 3. Plain auto -> full_access (skip_permissions): resume on skip, close on plain.
    ops.length = 0;
    const r2 = await transitionAntigravitySessionPermission({
      current: {
        acpSessionId: 'sid-1',
        cwd: '/tmp',
        profile: 'plain',
        acpMode: 'auto',
        activeTurn: false,
      },
      target: { profile: 'skip_permissions', acpMode: 'default' },
      getClient,
    });
    assert.equal(r2.switchedProcess, true);
    assert.deepEqual(ops, ['skip:resume:sid-1:/tmp', 'plain:close:sid-1']);

    // 4. Full_access -> plain plan: resume on plain, setMode(plan) on plain, close on skip.
    ops.length = 0;
    const r3 = await transitionAntigravitySessionPermission({
      current: {
        acpSessionId: 'sid-1',
        cwd: '/tmp',
        profile: 'skip_permissions',
        acpMode: 'default',
        activeTurn: false,
      },
      target: { profile: 'plain', acpMode: 'plan' },
      getClient,
    });
    assert.equal(r3.switchedProcess, true);
    assert.deepEqual(ops, ['plain:resume:sid-1:/tmp', 'plain:setMode:sid-1:plan', 'skip:close:sid-1']);
  });

  it('replays newly captured Phase 3 fixtures (reverse resume, auto, plan) cleanly', () => {
    // 1. Reverse resume (plain -> --dangerously-skip-permissions): 0 permissions, recalls apricot.
    const reverseRows = loadFixture('resume-plain-to-skip-permissions.ndjson');
    assert.equal(
      reverseRows.filter((r) => r.frame.method === 'session/request_permission').length,
      0,
    );
    const reverseState = createAntigravityMapperState();
    const reverseEvents = reverseRows
      .filter((r) => r.dir === 'agent->client' && r.frame.method === 'session/update')
      .flatMap((r) =>
        mapAntigravitySessionUpdate(
          'chat-rev',
          (r.frame.params as { update: AcpSessionUpdate }).update,
          reverseState,
        ),
      );
    const reverseText = reverseEvents
      .filter((e) => e.kind === 'runtime' && e.event.type === 'assistant_delta')
      .map((e) => (e.kind === 'runtime' && e.event.type === 'assistant_delta' ? e.event.text : ''))
      .join('');
    assert.ok(reverseText.toLowerCase().includes('apricot'));
    assert.ok(reverseEvents.some((e) => e.kind === 'runtime' && e.event.type === 'file_changed'));

    // 2. Auto mode: 0 permissions for workspace write + cat + rm, sets mode to auto.
    const autoRows = loadFixture('mode-auto-tools.ndjson');
    assert.equal(
      autoRows.filter((r) => r.frame.method === 'session/request_permission').length,
      0,
    );
    const autoState = createAntigravityMapperState();
    const autoEvents = autoRows
      .filter((r) => r.dir === 'agent->client' && r.frame.method === 'session/update')
      .flatMap((r) =>
        mapAntigravitySessionUpdate(
          'chat-auto',
          (r.frame.params as { update: AcpSessionUpdate }).update,
          autoState,
        ),
      );
    assert.ok(autoEvents.some((e) => e.kind === 'current_mode' && e.modeId === 'auto'));

    // 3. Plan mode: mode is plan and never writes workspace plan-test.txt.
    const planRows = loadFixture('mode-plan-write-attempt.ndjson');
    const planState = createAntigravityMapperState();
    const planEvents = planRows
      .filter((r) => r.dir === 'agent->client' && r.frame.method === 'session/update')
      .flatMap((r) =>
        mapAntigravitySessionUpdate(
          'chat-plan',
          (r.frame.params as { update: AcpSessionUpdate }).update,
          planState,
        ),
      );
    assert.ok(planEvents.some((e) => e.kind === 'current_mode' && e.modeId === 'plan'));
    const writtenPaths = planEvents
      .filter((e) => e.kind === 'runtime' && e.event.type === 'file_changed')
      .flatMap((e) => (e.kind === 'runtime' && e.event.type === 'file_changed' ? e.event.paths : []));
    assert.equal(writtenPaths.some((p) => p.endsWith('plan-test.txt')), false);
  });

  it('wires resolveProfileAutoReviewSupport, permission-capability route, and resolveChatMessageRoute for Antigravity', async () => {
    assert.equal(
      resolveProfileAutoReviewSupport({ runtime: 'antigravity_runtime', claudeSdkSupported: false }),
      true,
      'Antigravity auto_review must not depend on Claude SDK probe',
    );

    const prevDisabled = process.env.ANTIGRAVITY_DISABLED;
    try {
      process.env.ANTIGRAVITY_DISABLED = '1';
      const res = await getPermissionCapabilityRoute(
        new Request('http://localhost/api/chat/permission-capability?runtime=antigravity_runtime'),
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        autoReview: { supported: boolean; source: string; runtime?: string; unavailableReason?: string };
      };
      assert.equal(body.autoReview.runtime, 'antigravity_runtime');
      assert.equal(body.autoReview.supported, false);
      assert.equal(body.autoReview.unavailableReason, 'runtime');
    } finally {
      if (prevDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
      else process.env.ANTIGRAVITY_DISABLED = prevDisabled;
    }

    // resolveChatMessageRoute enforces U1 + U2 without touching provider resolver.
    const valid = resolveChatMessageRoute(
      {
        provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        model: 'gemini-4-neon',
        requestProviderId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        requestModel: 'gemini-4-neon',
      },
      'antigravity_runtime',
    );
    assert.ok(valid);
    assert.equal(valid.model, 'gemini-4-neon');
    assert.equal(valid._antigravityAccount, true);

    assert.equal(
      resolveChatMessageRoute(
        {
          provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          model: 'claude-opus-5-5',
        },
        'antigravity_runtime',
      ),
      undefined,
    );
    assert.equal(
      resolveChatMessageRoute(
        {
          provider_id: 'env',
          model: 'gemini-4-neon',
        },
        'antigravity_runtime',
      ),
      undefined,
    );
  });
});
