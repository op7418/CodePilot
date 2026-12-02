/**
 * Phase 5 entrypoint & callScene policy tests for Antigravity Runtime:
 * - U6: IM cannot create Antigravity chats or `/bind` to Antigravity chats;
 *   global default Antigravity fails explicitly in IM new-chat creation.
 * - U7: Each runtime declares `allowedCallScenes` in `runtime-catalog.ts`,
 *   enforced uniformly at `streamClaude` and `antigravityRuntime.stream`; IM
 *   bindings store only chat -> session id (no "Bridge route is stale").
 * - D6: Global default Antigravity fails closed when `agy` is unavailable.
 * - Pre-Phase 7 scheduled task gate: `/api/tasks/schedule` and
 *   `ensureTaskBoundSession` reject Antigravity origin/bound sessions while
 *   letting other runtimes schedule and run normally (counter-examples).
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
import { NextRequest } from 'next/server';
import {
  RuntimeCallSceneBlockedError,
  assertRuntimeCallSceneAllowed,
  isRuntimeCallSceneAllowed,
  requireRuntimeRegistration,
} from '@/lib/runtime/runtime-catalog';
import { resolveRuntime } from '@/lib/runtime';
import {
  AutomaticSessionRouteError,
  resolveAutomaticSessionRoute,
} from '@/lib/runtime/automatic-session-route';
import { ANTIGRAVITY_ACCOUNT_PROVIDER_ID } from '@/lib/antigravity/models';
import { createAntigravityRuntime } from '@/lib/antigravity/runtime';
import {
  BridgeUnsupportedRuntimeError,
  bindToSession,
  createBinding,
} from '@/lib/bridge/channel-router';
import { processMessage } from '@/lib/bridge/conversation-engine';
import { PUT as putBridgeSettingsRoute } from '@/app/api/bridge/settings/route';
import { POST as postScheduleTaskRoute } from '@/app/api/tasks/schedule/route';
import { ensureTaskBoundSession } from '@/lib/agent-task-runner';
import {
  createProvider,
  createSession,
  deleteProvider,
  deleteScheduledTask,
  deleteSession,
  getAllProviders,
  getDb,
  setSetting,
  updateSessionRouteCas,
} from '@/lib/db';
import type { ScheduledTask } from '@/types';

async function readSseError(stream: ReadableStream<string>): Promise<string | null> {
  const reader = stream.getReader();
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
      const ev = JSON.parse(line.slice(6)) as { type: string; data: string };
      if (ev.type === 'error') return ev.data;
    }
  }
  return null;
}

describe('Phase 5 — Runtime callScene catalog & D6 global-default fail-closed', () => {
  let savedDisabled: string | undefined;

  beforeEach(() => {
    savedDisabled = process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_DISABLED = '1';
  });

  afterEach(() => {
    setSetting('agent_runtime', 'auto');
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
  });

  it('declares interactive_chat-only allowedCallScenes for antigravity_runtime and rejects bridge / scheduled_task', () => {
    const reg = requireRuntimeRegistration('antigravity_runtime');
    assert.deepEqual(reg.allowedCallScenes, ['interactive_chat']);
    assert.equal(isRuntimeCallSceneAllowed('antigravity_runtime', 'interactive_chat'), true);
    assert.equal(isRuntimeCallSceneAllowed('antigravity_runtime', 'bridge'), false);
    assert.equal(isRuntimeCallSceneAllowed('antigravity_runtime', 'scheduled_task'), false);
    assert.equal(isRuntimeCallSceneAllowed('antigravity_runtime', 'assistant_heartbeat'), false);

    // Counter-examples: existing runtimes still accept bridge and scheduled_task.
    for (const rt of ['claude_code', 'codepilot_runtime', 'codex_runtime'] as const) {
      assert.equal(isRuntimeCallSceneAllowed(rt, 'interactive_chat'), true);
      assert.equal(isRuntimeCallSceneAllowed(rt, 'bridge'), true);
      assert.equal(isRuntimeCallSceneAllowed(rt, 'scheduled_task'), true);
    }

    assert.throws(
      () => assertRuntimeCallSceneAllowed('antigravity_runtime', 'bridge'),
      (err: unknown) => err instanceof RuntimeCallSceneBlockedError && err.callScene === 'bridge',
    );
    assert.throws(
      () => assertRuntimeCallSceneAllowed('antigravity_runtime', 'scheduled_task'),
      (err: unknown) => err instanceof RuntimeCallSceneBlockedError && err.callScene === 'scheduled_task',
    );
    // Fail-closed when callScene is omitted on a restricted runtime.
    assert.throws(
      () => assertRuntimeCallSceneAllowed('antigravity_runtime', undefined),
      (err: unknown) => err instanceof RuntimeCallSceneBlockedError && err.callScene === 'unknown',
    );
  });

  it('enforces callScene gate at antigravityRuntime.stream entry before spawning agy (including missing callScene)', async () => {
    let clientCalls = 0;
    const runtime = createAntigravityRuntime({
      getClient: async () => {
        clientCalls += 1;
        throw new Error('must never spawn client for blocked callScene');
      },
      isAvailable: () => true,
      liveSessions: new Map(),
    });

    for (const blockedScene of ['bridge', 'scheduled_task', 'assistant_heartbeat', undefined] as const) {
      const errMsg = await readSseError(
        runtime.stream({
          prompt: 'hello',
          callScene: blockedScene as never,
          sessionId: 'sess-gate-test',
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          model: 'gemini-4-neon',
          workingDirectory: '/tmp',
        }),
      );
      assert.ok(errMsg, `callScene "${String(blockedScene)}" must emit an error event`);
      assert.equal(clientCalls, 0, `callScene "${String(blockedScene)}" must never touch ACP client`);
    }
  });

  it('D6: fails closed without falling back when global default agent_runtime is antigravity_runtime and agy is unavailable', () => {
    process.env.ANTIGRAVITY_DISABLED = '1';
    setSetting('agent_runtime', 'antigravity_runtime');
    assert.throws(
      () => resolveRuntime(),
      /Antigravity Runtime is selected.*agy/i,
    );
    assert.throws(
      () => resolveRuntime('auto'),
      /Antigravity Runtime is selected.*agy/i,
    );
  });
});

describe('Phase 5 — IM bridge U6/U7 gates and stateless channel bindings', () => {
  const createdSessionIds: string[] = [];
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-bridge-agy-'));
    setSetting('bridge_default_work_dir', tmpDir);
    setSetting('bridge_default_provider_id', '');
    setSetting('bridge_default_model', '');
    setSetting('agent_runtime', 'auto');
  });

  afterEach(() => {
    for (const id of createdSessionIds.splice(0)) {
      try { deleteSession(id); } catch { /* ignore */ }
    }
    for (const p of getAllProviders()) deleteProvider(p.id);
    getDb().prepare('DELETE FROM channel_bindings').run();
    setSetting('agent_runtime', 'auto');
    setSetting('bridge_default_provider_id', '');
    setSetting('bridge_default_model', '');
    setSetting('bridge_default_work_dir', '');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks /bind to Antigravity sessions while allowing normal sessions and dropping stale-route errors', async () => {
    const provider = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-bridge',
    });

    const normalSession = createSession(
      'Normal Chat',
      'deepseek-chat',
      '',
      tmpDir,
      'code',
      provider.id,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'codepilot_runtime', state: 'bound', source: 'first_execution' },
    );
    const agySession = createSession(
      'Antigravity Chat',
      'gemini-4-neon',
      '',
      tmpDir,
      'code',
      ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'antigravity_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(normalSession.id, agySession.id);

    const address = { channelType: 'telegram' as const, chatId: 'chat-u6-1', displayName: 'Tester' };

    // Counter-example: binding to a normal CodePilot session succeeds and does not copy route fields.
    const normalBinding = bindToSession(address, normalSession.id);
    assert.ok(normalBinding);
    assert.equal(normalBinding.codepilotSessionId, normalSession.id);
    assert.equal(normalBinding.model, '');
    assert.equal(normalBinding.providerId, undefined);

    // Changing the session's model later does not produce a "Bridge route is stale" error.
    const cas = updateSessionRouteCas({
      sessionId: normalSession.id,
      expectedRouteRevision: 0,
      route: {
        runtimeId: 'codepilot_runtime',
        providerId: provider.id,
        modelId: 'deepseek-reasoner',
      },
    });
    assert.equal(cas.ok, true);
    const engineSrc = fs.readFileSync(
      path.resolve(__dirname, '../../lib/bridge/conversation-engine.ts'),
      'utf8',
    );
    assert.equal(engineSrc.includes('Bridge route is stale'), false);

    // U6: binding to an Antigravity session throws BridgeUnsupportedRuntimeError.
    assert.throws(
      () => bindToSession({ ...address, chatId: 'chat-u6-2' }, agySession.id),
      (err: unknown) =>
        err instanceof BridgeUnsupportedRuntimeError
        && err.message.includes('IM 不支持 Antigravity'),
    );

    // Defense in depth: even if a legacy binding row points to an Antigravity session,
    // `processMessage` rejects it before writing messages or invoking any model.
    await assert.rejects(
      () =>
        processMessage(
          {
            id: 'legacy-bad-binding',
            channelType: 'telegram',
            chatId: 'chat-legacy-agy',
            codepilotSessionId: agySession.id,
            sdkSessionId: '',
            workingDirectory: tmpDir,
            model: '',
            mode: 'code',
            active: true,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
          'hello from im',
        ),
      (err: unknown) =>
        err instanceof RuntimeCallSceneBlockedError
        && err.runtimeId === 'antigravity_runtime'
        && err.callScene === 'bridge',
    );
  });

  it('rejects IM new-session creation when global default is Antigravity and rejects antigravity_account in bridge settings', async () => {
    setSetting('agent_runtime', 'antigravity_runtime');

    // No bridge default provider configured -> explicit U6 error, never silently swaps runtime.
    assert.throws(
      () => resolveAutomaticSessionRoute('bridge'),
      (err: unknown) =>
        err instanceof AutomaticSessionRouteError
        && err.message === 'IM 不支持 Antigravity，请在桥接设置里选择其他服务商',
    );
    assert.throws(
      () => createBinding({ channelType: 'telegram', chatId: 'chat-new-agy' }),
      /IM 不支持 Antigravity，请在桥接设置里选择其他服务商/,
    );

    // Bridge settings API rejects saving `antigravity_account`.
    const badSettingsRes = await putBridgeSettingsRoute(
      new Request('http://localhost/api/bridge/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          settings: { bridge_default_provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID },
        }),
      }),
    );
    assert.equal(badSettingsRes.status, 400);

    // Following the prompt and configuring another provider in Bridge Settings succeeds.
    const provider = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-bridge-override',
    });
    getDb().prepare('UPDATE api_providers SET is_active = 1 WHERE id = ?').run(provider.id);
    setSetting('bridge_default_provider_id', provider.id);
    setSetting('bridge_default_model', 'deepseek-chat');

    const binding = createBinding({ channelType: 'telegram', chatId: 'chat-override-ok' });
    createdSessionIds.push(binding.codepilotSessionId);
    assert.ok(binding.codepilotSessionId);
    assert.equal(binding.model, '');
    assert.equal(binding.providerId, undefined);
  });

  it('resolves bridge provider override via runtime-compat + cli_enabled (e.g. Claude-Code-only third-party OpenRouter Anthropic skin)', () => {
    setSetting('agent_runtime', 'antigravity_runtime');
    setSetting('cli_enabled', 'false');

    // Third-party OpenRouter Anthropic skin (`/api`) only supports claude_code / codex_runtime,
    // NOT codepilot_runtime. Even with cli_enabled='false', routing must NOT blindly guess
    // codepilot_runtime by provider id.
    const openRouterAnthropic = createProvider({
      name: 'OpenRouter Anthropic Skin',
      provider_type: 'openrouter',
      protocol: 'openrouter',
      preset_key: 'openrouter',
      base_url: 'https://openrouter.ai/api',
      api_key: 'sk-or-test-anthropic-skin',
    });
    getDb().prepare('UPDATE api_providers SET is_active = 1 WHERE id = ?').run(openRouterAnthropic.id);

    const route = resolveAutomaticSessionRoute('bridge', {
      providerId: openRouterAnthropic.id,
      modelId: 'anthropic/claude-sonnet-4',
    });
    assert.equal(route.runtimeId, 'claude_code');
    assert.equal(route.providerId, openRouterAnthropic.id);

    // Unified Chinese error message when scheduled_task is blocked on Antigravity.
    assert.throws(
      () => resolveAutomaticSessionRoute('scheduled_task'),
      (err: unknown) =>
        err instanceof AutomaticSessionRouteError
        && err.message.includes('Antigravity 运行时暂不支持定时任务'),
    );
  });
});

describe('Phase 5 — Pre-Phase 7 scheduled task entry blocks and counter-examples', () => {
  const createdSessionIds: string[] = [];
  const createdTaskIds: string[] = [];

  afterEach(() => {
    for (const tid of createdTaskIds.splice(0)) {
      try { deleteScheduledTask(tid); } catch { /* ignore */ }
    }
    for (const sid of createdSessionIds.splice(0)) {
      try { deleteSession(sid); } catch { /* ignore */ }
    }
    for (const p of getAllProviders()) deleteProvider(p.id);
  });

  it('rejects scheduling and running ai_task from an Antigravity chat while allowing other runtimes', async () => {
    const provider = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-task',
    });

    const agyOrigin = createSession(
      'Antigravity Origin',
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
    const cpOrigin = createSession(
      'CodePilot Origin',
      'deepseek-chat',
      '',
      '/tmp',
      'code',
      provider.id,
      undefined,
      undefined,
      undefined,
      { runtimeId: 'codepilot_runtime', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(agyOrigin.id, cpOrigin.id);

    // 1. /api/tasks/schedule rejects Antigravity origin session for ai_task.
    const agyScheduleRes = await postScheduleTaskRoute(
      new NextRequest('http://localhost/api/tasks/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Blocked Agy Task',
          prompt: 'check repo',
          schedule_type: 'interval',
          schedule_value: '1h',
          kind: 'ai_task',
          origin_session_id: agyOrigin.id,
          working_directory: '/tmp',
        }),
      }),
    );
    assert.equal(agyScheduleRes.status, 400);
    const agyScheduleBody = (await agyScheduleRes.json()) as { code?: string; error?: string };
    assert.equal(agyScheduleBody.code, 'RUNTIME_CALL_SCENE_UNSUPPORTED');

    // 2. Counter-example: /api/tasks/schedule accepts CodePilot origin session.
    const cpScheduleRes = await postScheduleTaskRoute(
      new NextRequest('http://localhost/api/tasks/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Allowed CP Task',
          prompt: 'check repo',
          schedule_type: 'interval',
          schedule_value: '1h',
          kind: 'ai_task',
          origin_session_id: cpOrigin.id,
          working_directory: '/tmp',
        }),
      }),
    );
    assert.equal(cpScheduleRes.status, 200);
    const cpTask = ((await cpScheduleRes.json()) as { task: ScheduledTask }).task;
    createdTaskIds.push(cpTask.id);

    // 3. ensureTaskBoundSession rejects Antigravity origin AND succeeds for CodePilot origin.
    await assert.rejects(
      () =>
        ensureTaskBoundSession({
          ...cpTask,
          id: 'fake-agy-task',
          session_id: undefined,
          origin_session_id: agyOrigin.id,
        }),
      (err: unknown) =>
        err instanceof RuntimeCallSceneBlockedError
        && err.runtimeId === 'antigravity_runtime'
        && err.callScene === 'scheduled_task',
    );

    const boundTaskSessionId = await ensureTaskBoundSession(cpTask);
    createdSessionIds.push(boundTaskSessionId);
    assert.ok(boundTaskSessionId);
    assert.notEqual(boundTaskSessionId, cpOrigin.id);
  });
});
