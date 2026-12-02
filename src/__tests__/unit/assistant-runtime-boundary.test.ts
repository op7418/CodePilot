import '../db-isolation.setup';

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  createProvider,
  createSession,
  deleteProvider,
  deleteSession,
  getAllProviders,
  getAllSessions,
  getDb,
  getHeartbeatTask,
  getMessages,
  getSession,
  listTaskRunLogs,
  removeHeartbeatTask,
  setDefaultProviderId,
  setSetting,
  updateScheduledTask,
  addMessage,
} from '@/lib/db';
import { initializeWorkspace, loadState, saveState } from '@/lib/assistant-workspace';
import { reconcileAssistantHeartbeat } from '@/lib/assistant-heartbeat';
import { runScheduledAgentTask, ensureTaskBoundSession } from '@/lib/agent-task-runner';
import {
  ASSISTANT_MODEL_SETTING,
  ASSISTANT_PROVIDER_ID_SETTING,
  AutomaticSessionRouteError,
  inspectAssistantRuntimeRoute,
  resolveAutomaticSessionRoute,
} from '@/lib/runtime/automatic-session-route';
import { setProviderCallPolicyObserverForTests } from '@/lib/provider-call-policy';
import { POST as workspaceSessionPOST } from '@/app/api/workspace/session/route';
import { GET as settingsWorkspaceGET, PATCH as settingsWorkspacePATCH } from '@/app/api/settings/workspace/route';
import { validateRuntimeRoute } from '@/lib/runtime/route-validation';
import { GET as listProviderModels } from '@/app/api/providers/models/route';

const originalAnthropicKey = process.env.ANTHROPIC_API_KEY;
const originalXaiOAuthEnabled = process.env.CODEPILOT_XAI_OAUTH_ENABLED;

function clearAllProvidersAndVirtuals(): void {
  for (const p of getAllProviders()) deleteProvider(p.id);
  setDefaultProviderId('');
  setSetting('global_default_model', '');
  setSetting('global_default_model_provider', '');
  setSetting('default_model', '');
  setSetting(ASSISTANT_PROVIDER_ID_SETTING, '');
  setSetting(ASSISTANT_MODEL_SETTING, '');
  setSetting('openai_oauth_access_token', '');
  setSetting('openai_oauth_refresh_token', '');
  setSetting('openai_oauth_expires_at', '');
  setSetting('openai_oauth_plan', '');
  setSetting('xai_oauth_bundle', '');
  setSetting('anthropic_auth_token', '');
}

describe('Phase 1 — Assistant runtime boundary & heartbeat status reasons', () => {
  let workspace: string;
  const createdSessionIds: string[] = [];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'codepilot-assistant-boundary-'));
    initializeWorkspace(workspace);
    setSetting('assistant_workspace_path', workspace);
    fs.writeFileSync(path.join(workspace, 'HEARTBEAT.md'), '# Heartbeat\n\n- Check pending PRs\n', 'utf-8');
    removeHeartbeatTask();
    clearAllProvidersAndVirtuals();
    process.env.CODEPILOT_XAI_OAUTH_ENABLED = '1';
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    setProviderCallPolicyObserverForTests(null);
    removeHeartbeatTask();
    for (const id of createdSessionIds.splice(0)) deleteSession(id);
    for (const s of getAllSessions()) {
      if (s.working_directory === workspace) deleteSession(s.id);
    }
    clearAllProvidersAndVirtuals();
    setSetting('assistant_workspace_path', '');
    setSetting('agent_runtime', 'auto');
    if (originalAnthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = originalAnthropicKey;
    if (originalXaiOAuthEnabled === undefined) delete process.env.CODEPILOT_XAI_OAUTH_ENABLED;
    else process.env.CODEPILOT_XAI_OAUTH_ENABLED = originalXaiOAuthEnabled;
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('pins user_onboarding, user_checkin, and assistant_heartbeat to codepilot_runtime regardless of global runtime', () => {
    const deepseek = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-deepseek-never-sent',
    });

    for (const globalRuntime of ['claude-code-sdk', 'native', 'codex_runtime', 'antigravity_runtime'] as const) {
      setSetting('agent_runtime', globalRuntime);
      for (const scene of ['user_onboarding', 'user_checkin', 'assistant_heartbeat'] as const) {
        const route = resolveAutomaticSessionRoute(scene);
        assert.equal(route.runtimeId, 'codepilot_runtime', `${scene} under ${globalRuntime} must pin codepilot_runtime`);
        assert.equal(route.providerId, deepseek.id);
        assert.ok(route.modelId.length > 0);
      }
    }
  });

  it('keeps env usable for ordinary codepilot_runtime chats while excluding env and codex_account from assistant routes', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-test-never-sent';
    setDefaultProviderId('env');
    setSetting('default_model', 'sonnet');
    setSetting('agent_runtime', 'claude-code-sdk');

    // Ordinary codepilot_runtime chat using ANTHROPIC_API_KEY (env) stays valid
    const validation = await validateRuntimeRoute({
      runtimeId: 'codepilot_runtime',
      providerId: 'env',
      modelId: 'sonnet',
    });
    assert.equal(validation.ok, true);

    // /api/providers/models?runtime=codepilot_runtime keeps env usable while omitting codex_account
    const modelsRes = await listProviderModels(
      new NextRequest('http://localhost:3000/api/providers/models?runtime=codepilot_runtime'),
    );
    const modelsJson = await modelsRes.json() as { groups: Array<{ provider_id: string }> };
    assert.equal(modelsJson.groups.some(g => g.provider_id === 'codex_account'), false);

    // Assistant routes must still exclude env and codex_account
    assert.throws(
      () => resolveAutomaticSessionRoute('assistant_heartbeat'),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'NO_CODEPILOT_PROVIDER',
    );
    assert.throws(
      () => resolveAutomaticSessionRoute('user_checkin', { providerId: 'env', modelId: 'sonnet' }),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'NO_CODEPILOT_PROVIDER',
    );
    assert.throws(
      () => resolveAutomaticSessionRoute('user_onboarding', { providerId: 'codex_account', modelId: 'gpt-5' }),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'NO_CODEPILOT_PROVIDER',
    );
    assert.throws(
      () => resolveAutomaticSessionRoute('user_onboarding', { providerId: 'antigravity_account', modelId: 'gemini-4-neon' }),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'NO_CODEPILOT_PROVIDER',
    );
    // D4 + pre-Phase 7: IM bridge and scheduled tasks exclude Antigravity Runtime
    assert.throws(
      () => resolveAutomaticSessionRoute('bridge', { runtimeId: 'antigravity_runtime', providerId: 'antigravity_account', modelId: 'gemini-4-neon' }),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'ROUTE_UNAVAILABLE',
    );
    assert.throws(
      () => resolveAutomaticSessionRoute('scheduled_task', { runtimeId: 'antigravity_runtime', providerId: 'antigravity_account', modelId: 'gemini-4-neon' }),
      (err: unknown) => err instanceof AutomaticSessionRouteError && err.code === 'ROUTE_UNAVAILABLE',
    );
  });

  it('does not reuse or mutate a legacy claude_code assistant session on check-in; creates a new codepilot_runtime session', async () => {
    const deepseek = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-deepseek-never-sent',
    });
    setSetting('agent_runtime', 'claude-code-sdk');

    const legacyClaudeSession = createSession(
      'Old Claude Assistant Chat',
      'sonnet',
      undefined,
      workspace,
      'code',
      'env',
      undefined,
      'user',
      'manual',
      { runtimeId: 'claude_code', state: 'bound', source: 'assistant_session_create' },
    );
    createdSessionIds.push(legacyClaudeSession.id);
    addMessage(legacyClaudeSession.id, 'user', 'Remember this old message');

    const res = await workspaceSessionPOST(
      new NextRequest('http://localhost:3000/api/workspace/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'checkin' }),
      }),
    );
    assert.equal(res.status, 200);
    const data = await res.json() as { session: { id: string; runtime_pin: string; provider_id: string } };
    createdSessionIds.push(data.session.id);

    assert.notEqual(data.session.id, legacyClaudeSession.id, 'must not reuse claude_code session');
    assert.equal(data.session.runtime_pin, 'codepilot_runtime');
    assert.equal(data.session.provider_id, deepseek.id);

    // Legacy session stays completely untouched
    const reloadedLegacy = getSession(legacyClaudeSession.id)!;
    assert.equal(reloadedLegacy.runtime_pin, 'claude_code');
    assert.equal(reloadedLegacy.provider_id, 'env');
    assert.equal(getMessages(legacyClaudeSession.id).messages.length, 1);

    // Subsequent checkin reuses the newly created codepilot_runtime session
    const secondRes = await workspaceSessionPOST(
      new NextRequest('http://localhost:3000/api/workspace/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'checkin' }),
      }),
    );
    const secondData = await secondRes.json() as { session: { id: string } };
    assert.equal(secondData.session.id, data.session.id);
  });

  it('records skipped_no_provider with 0 provider calls, 0 notifications, and 0 new sessions when only Claude Code env exists', async () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-test-never-sent';
    setDefaultProviderId('env');
    setSetting('default_model', 'sonnet');
    setSetting('agent_runtime', 'claude-code-sdk');

    const state = loadState(workspace);
    state.heartbeatEnabled = true;
    saveState(workspace, state);
    await reconcileAssistantHeartbeat();
    const task = getHeartbeatTask()!;

    const sessionsBefore = getAllSessions().length;
    const countNotificationEvents = () => (
      getDb().prepare('SELECT COUNT(*) AS n FROM notification_events').get() as { n: number }
    ).n;
    const eventsBefore = countNotificationEvents();
    let providerBoundaryHits = 0;
    setProviderCallPolicyObserverForTests(() => { providerBoundaryHits += 1; });

    const runResult = await runScheduledAgentTask(task);
    assert.equal(runResult.status, 'skipped_no_provider');
    assert.equal(providerBoundaryHits, 0, 'must not touch provider boundary when no CodePilot provider exists');
    assert.equal(getAllSessions().length, sessionsBefore, 'must not create a session when skipped_no_provider');
    assert.equal(countNotificationEvents(), eventsBefore, 'must not emit system notifications');
    assert.equal(listTaskRunLogs(task.id, 1)[0]?.status, 'skipped_no_provider');

    // Workspace session endpoint returns structured 409 NO_CODEPILOT_PROVIDER
    const sessionRes = await workspaceSessionPOST(
      new NextRequest('http://localhost:3000/api/workspace/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'checkin' }),
      }),
    );
    assert.equal(sessionRes.status, 409);
    const sessionErr = await sessionRes.json() as { code: string };
    assert.equal(sessionErr.code, 'NO_CODEPILOT_PROVIDER');
  });

  it('distinguishes interactive_only (skipped_provider_policy) from general API Key, Code Plan, ChatGPT OAuth, and Grok OAuth', async () => {
    const state = loadState(workspace);
    state.heartbeatEnabled = true;
    saveState(workspace, state);
    await reconcileAssistantHeartbeat();
    const task = getHeartbeatTask()!;

    // 1. interactive_only preset (Bailian Coding Plan): heartbeat -> skipped_provider_policy, interactive checkin -> allowed
    const bailian = createProvider({
      name: 'Bailian Coding Plan',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'bailian-coding-plan',
      base_url: 'https://coding.dashscope.aliyuncs.com/apps/anthropic',
      api_key: 'sk-test-bailian-never-sent',
    });
    setDefaultProviderId(bailian.id);

    let providerBoundaryHits = 0;
    setProviderCallPolicyObserverForTests(() => { providerBoundaryHits += 1; });
    const policyRun = await runScheduledAgentTask(task);
    assert.equal(policyRun.status, 'skipped_provider_policy');
    assert.equal(providerBoundaryHits, 0);
    assert.equal(listTaskRunLogs(task.id, 1)[0]?.status, 'skipped_provider_policy');
    assert.equal(inspectAssistantRuntimeRoute(workspace).status, 'interactive_only');

    // Interactive assistant checkin with the same interactive_only provider STILL succeeds
    const interactiveRoute = resolveAutomaticSessionRoute('user_checkin');
    assert.equal(interactiveRoute.runtimeId, 'codepilot_runtime');
    assert.equal(interactiveRoute.providerId, bailian.id);
    deleteProvider(bailian.id);
    setDefaultProviderId('');

    // 2. Code Plan (non-interactive_only, e.g. Kimi Coding Plan) -> ready
    const kimiPlan = createProvider({
      name: 'Kimi Coding Plan',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'kimi-coding-plan',
      base_url: 'https://api.kimi.com/coding/',
      api_key: 'sk-test-kimi-never-sent',
    });
    assert.equal(inspectAssistantRuntimeRoute(workspace).status, 'ready');
    assert.equal(resolveAutomaticSessionRoute('assistant_heartbeat').providerId, kimiPlan.id);
    deleteProvider(kimiPlan.id);

    // 3. Pay-as-you-go API Key (DeepSeek) -> ready
    const apiKeyProvider = createProvider({
      name: 'DeepSeek API',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-deepseek-never-sent',
    });
    assert.equal(inspectAssistantRuntimeRoute(workspace).status, 'ready');
    assert.equal(resolveAutomaticSessionRoute('assistant_heartbeat').providerId, apiKeyProvider.id);
    deleteProvider(apiKeyProvider.id);

    // 4. ChatGPT OAuth (openai-oauth) -> ready
    setSetting('openai_oauth_access_token', 'oauth-test-access-never-sent');
    setSetting('openai_oauth_refresh_token', 'oauth-test-refresh-never-sent');
    setSetting('openai_oauth_expires_at', String(Date.now() + 3600_000));
    setSetting('openai_oauth_plan', 'plus');
    const openaiInspection = inspectAssistantRuntimeRoute(workspace);
    assert.equal(openaiInspection.status, 'ready');
    assert.equal(openaiInspection.providerId, 'openai-oauth');
    assert.equal(resolveAutomaticSessionRoute('assistant_heartbeat').providerId, 'openai-oauth');
    setSetting('openai_oauth_access_token', '');
    setSetting('openai_oauth_refresh_token', '');
    setSetting('openai_oauth_expires_at', '');

    // 5. Grok Build OAuth (xai-oauth) -> ready
    setSetting('xai_oauth_bundle', JSON.stringify({
      accessToken: 'xai-test-access-never-sent',
      refreshToken: 'xai-test-refresh-never-sent',
      expiresAt: Date.now() + 3600_000,
      updatedAt: Date.now(),
    }));
    const xaiInspection = inspectAssistantRuntimeRoute(workspace);
    assert.equal(xaiInspection.status, 'ready');
    assert.equal(xaiInspection.providerId, 'xai-oauth');
    assert.equal(resolveAutomaticSessionRoute('assistant_heartbeat').providerId, 'xai-oauth');
  });

  it('keeps bridge and scheduled_task bound to claude_code when global runtime is claude_code', async () => {
    const { getActiveChatRuntime } = await import('@/lib/chat-runtime');
    process.env.ANTHROPIC_API_KEY = 'sk-ant-env-test-never-sent';
    setDefaultProviderId('env');
    setSetting('default_model', 'sonnet');
    setSetting('cli_enabled', 'true');
    setSetting('agent_runtime', 'claude-code-sdk');

    // Bridge still follows global active runtime (claude_code when CLI is installed)
    const activeRuntime = getActiveChatRuntime();
    const bridgeRoute = resolveAutomaticSessionRoute('bridge', {
      runtimeId: activeRuntime === 'claude_code' ? undefined : 'claude_code',
    });
    assert.equal(bridgeRoute.runtimeId, 'claude_code');
    assert.equal(bridgeRoute.providerId, 'env');

    // Scheduled task still inherits origin session's claude_code runtime
    const origin = createSession(
      'Claude Origin',
      'sonnet',
      undefined,
      workspace,
      'code',
      'env',
      'default',
      'user',
      'manual',
      { runtimeId: 'claude_code', state: 'bound', source: 'first_execution' },
    );
    createdSessionIds.push(origin.id);
    const taskSessionId = await ensureTaskBoundSession({
      id: 'task-claude-origin-test',
      name: 'Claude Scheduled Task',
      prompt: 'Check status',
      schedule_type: 'cron',
      schedule_value: '0 9 * * *',
      kind: 'ai_task',
      source: 'user',
      origin_session_id: origin.id,
      working_directory: workspace,
      next_run: new Date(Date.now() + 3600_000).toISOString(),
      status: 'active',
      priority: 'normal',
      notify_on_complete: 1,
      consecutive_errors: 0,
      permanent: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    createdSessionIds.push(taskSessionId);
    assert.equal(getSession(taskSessionId)?.runtime_pin, 'claude_code');
  });

  it('heals legacy permanent=0 heartbeat task during reconcile (tech-debt #103) and exposes assistantRuntime via Settings API', async () => {
    const deepseek = createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-deepseek-never-sent',
    });

    const state = loadState(workspace);
    state.heartbeatEnabled = true;
    saveState(workspace, state);
    await reconcileAssistantHeartbeat();
    const task = getHeartbeatTask()!;

    // Simulate legacy pre-permanent row
    updateScheduledTask(task.id, { permanent: 0 });
    assert.equal(getHeartbeatTask()!.permanent, 0);

    await reconcileAssistantHeartbeat();
    assert.equal(getHeartbeatTask()!.permanent, 1, 'reconcile must heal legacy permanent=0 heartbeat rows');

    // GET /api/settings/workspace returns assistantRuntime + heartbeat.checklistEmpty
    const getRes = await settingsWorkspaceGET();
    assert.equal(getRes.status, 200);
    const getData = await getRes.json() as {
      assistantRuntime: { runtimeId: string; status: string; providerId: string; modelId: string };
      heartbeat: { checklistEmpty: boolean };
    };
    assert.equal(getData.assistantRuntime.runtimeId, 'codepilot_runtime');
    assert.equal(getData.assistantRuntime.status, 'ready');
    assert.equal(getData.assistantRuntime.providerId, deepseek.id);
    assert.equal(getData.heartbeat.checklistEmpty, false);

    // PATCH /api/settings/workspace rejects harness-only env for assistant route
    const badPatch = await settingsWorkspacePATCH(
      new NextRequest('http://localhost:3000/api/settings/workspace', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assistantProviderId: 'env', assistantModel: 'sonnet' }),
      }),
    );
    assert.equal(badPatch.status, 409);

    // PATCH /api/settings/workspace accepts a valid codepilot_runtime route
    const okPatch = await settingsWorkspacePATCH(
      new NextRequest('http://localhost:3000/api/settings/workspace', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assistantProviderId: deepseek.id,
          assistantModel: getData.assistantRuntime.modelId,
        }),
      }),
    );
    assert.equal(okPatch.status, 200);
  });
});
