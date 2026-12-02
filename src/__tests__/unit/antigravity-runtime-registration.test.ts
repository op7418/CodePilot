/**
 * Phase 2 unit & contract tests for Antigravity Runtime registration,
 * `antigravity_account` virtual provider isolation (U1), Gemini-only model
 * filtering (U2), `thought_level` extraction from `configOptions`, fail-closed
 * runtime resolution, and zero-projection capability/extension matrices.
 *
 * Runs completely offline without credentials or spawning real `agy`.
 */

import '../db-isolation.setup';

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { GET as getProviderModelsRoute } from '@/app/api/providers/models/route';
import { PUT as putAppSettingsRoute } from '@/app/api/settings/app/route';
import {
  buildRuntimeSwitchMarker,
  parseRuntimeSwitchMarker,
} from '@/components/chat/RuntimeSwitchMarker';
import {
  BUILTIN_RUNTIME_REGISTRATIONS,
  getPickerVisibleRuntimeIds,
  getRuntimeNoProjectionReason,
  requireRuntimeRegistration,
  runtimeProjectsCodePilotCapabilities,
} from '@/lib/runtime/runtime-catalog';
import { RUNTIME_IDS, isRuntimeId } from '@/lib/runtime/runtime-id';
import { getRuntime, predictNativeRuntime, resolveRuntime } from '@/lib/runtime';
import { resolveRuntimeForSession } from '@/lib/chat-runtime';
import { agentRuntimeToChatRuntime } from '@/lib/chat-runtime-shared';
import { runtimeDisplayLabelKey } from '@/lib/runtime/runtime-display';
import { getRuntimeContinuationPolicy, routeChangeMode } from '@/lib/runtime/continuation-policy';
import { validateRuntimeRoute } from '@/lib/runtime/route-validation';
import { getModelCompat } from '@/lib/runtime-compat';
import {
  ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
  __setAntigravityModelsFetcherForTest,
  buildAntigravityProviderModelGroup,
  clearAntigravitySessionConfigOptions,
  extractAntigravityModelsFromConfigOptions,
  extractAntigravityModelsFromSessionOpen,
  getAntigravitySessionConfigOptions,
  getAntigravityThoughtLevelsForModel,
  invalidateAntigravityModelsCache,
  isAllowedAntigravityModelId,
  listAntigravityModels,
  parseAntigravityModelsOutput,
  recordAntigravitySessionConfigOptions,
} from '@/lib/antigravity/models';
import type { AcpConfigOption, AcpSessionOpenResult } from '@/lib/antigravity/types';
import { capabilityMatrixForRuntime } from '@/lib/harness/capability-matrix';
import { compileContext } from '@/lib/harness/context-compiler';
import {
  deriveBuiltinMcpMatrix,
  deriveCliToolMatrix,
  deriveUserMcpMatrix,
  deriveSkillMatrix,
} from '@/lib/extension-injection-matrix';
import { BUILTIN_MCP_CATALOG } from '@/lib/builtin-mcp-catalog';
import { createProvider, deleteProvider, getAllProviders, setSetting } from '@/lib/db';
import type { ProviderRuntimeCompat } from '@/types';

const FIXTURE_DIR = path.resolve(__dirname, '../fixtures/antigravity-acp');

function readHandshakeSessionOpen(): AcpSessionOpenResult {
  const lines = fs
    .readFileSync(path.join(FIXTURE_DIR, 'handshake.ndjson'), 'utf8')
    .trim()
    .split(/\r?\n/);
  const row = lines
    .map((l) => JSON.parse(l) as { dir: string; frame: { id?: number; result?: AcpSessionOpenResult } })
    .find((r) => r.dir === 'agent->client' && r.frame.id === 2);
  assert.ok(row?.frame.result, 'handshake.ndjson must contain session/new result');
  return row.frame.result;
}

function readCarbonConfigUpdate(): AcpConfigOption[] {
  const lines = fs
    .readFileSync(path.join(FIXTURE_DIR, 'config-options-and-mode.ndjson'), 'utf8')
    .trim()
    .split(/\r?\n/);
  const updates = lines
    .map((l) => JSON.parse(l) as {
      dir: string;
      frame: { method?: string; params?: { update?: { sessionUpdate?: string; configOptions?: AcpConfigOption[] } } };
    })
    .filter(
      (r) =>
        r.dir === 'agent->client'
        && r.frame.method === 'session/update'
        && r.frame.params?.update?.sessionUpdate === 'config_option_update',
    )
    .map((r) => r.frame.params!.update!.configOptions!);
  const carbonUpdate = updates.find(
    (opts) => opts.find((o) => o.id === 'model')?.currentValue === 'gemini-4-carbon',
  );
  assert.ok(carbonUpdate, 'config-options-and-mode.ndjson must contain gemini-4-carbon config_option_update');
  return carbonUpdate;
}

describe('Phase 2 — Antigravity Runtime registration and fail-closed resolution', () => {
  let savedDisabled: string | undefined;

  beforeEach(() => {
    savedDisabled = process.env.ANTIGRAVITY_DISABLED;
    process.env.ANTIGRAVITY_DISABLED = '1';
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
  });

  afterEach(() => {
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
    setSetting('agent_runtime', 'auto');
    for (const p of getAllProviders()) deleteProvider(p.id);
    if (savedDisabled === undefined) delete process.env.ANTIGRAVITY_DISABLED;
    else process.env.ANTIGRAVITY_DISABLED = savedDisabled;
  });

  it('registers antigravity_runtime in catalog, RUNTIME_IDS, driver registry, and display helpers', () => {
    assert.ok(RUNTIME_IDS.includes('antigravity_runtime'));
    assert.equal(isRuntimeId('antigravity_runtime'), true);

    const reg = requireRuntimeRegistration('antigravity_runtime');
    assert.equal(reg.driverId, 'antigravity_runtime');
    assert.equal(reg.exposureKey, 'antigravity_acp');
    assert.equal(reg.icon, 'antigravity');
    assert.equal(reg.exposedInPicker, false);
    assert.deepEqual(reg.projectionModes, []);
    assert.equal(runtimeProjectsCodePilotCapabilities('antigravity_runtime'), false);
    assert.ok(getRuntimeNoProjectionReason('antigravity_runtime')?.zh);
    assert.ok(getRuntimeNoProjectionReason('antigravity_runtime')?.en);

    // Picker hides Antigravity until Phase 3 wires streaming (unless preview env flag is explicitly set).
    const prevFlag = process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    try {
      delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
      assert.equal(getPickerVisibleRuntimeIds().includes('antigravity_runtime'), false);
      process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';
      assert.equal(getPickerVisibleRuntimeIds().includes('antigravity_runtime'), true);
    } finally {
      if (prevFlag === undefined) delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
      else process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = prevFlag;
    }

    assert.ok(BUILTIN_RUNTIME_REGISTRATIONS.some((r) => r.id === 'antigravity_runtime'));
    assert.ok(getRuntime('antigravity_runtime'));
    assert.equal(resolveRuntimeForSession({ runtime_pin: 'antigravity_runtime' }), 'antigravity_runtime');
    assert.equal(agentRuntimeToChatRuntime('antigravity_runtime'), 'antigravity_runtime');
    assert.equal(runtimeDisplayLabelKey('antigravity_runtime'), 'runtimeSelector.antigravityRuntime');
    assert.equal(predictNativeRuntime('antigravity_account'), false);
  });

  it('fails closed without falling back when a session requests antigravity_runtime and agy is unavailable', () => {
    process.env.ANTIGRAVITY_DISABLED = '1';
    assert.throws(
      () => resolveRuntime('antigravity_runtime'),
      /Antigravity Runtime is selected.*agy/i,
    );
    assert.throws(
      () => resolveRuntime(undefined, 'antigravity_account'),
      /Antigravity Runtime is selected.*agy/i,
    );
  });

  it('declares in_session model change and unsupported provider/context import in continuation policy', () => {
    const policy = getRuntimeContinuationPolicy('antigravity_runtime');
    assert.equal(policy.modelChange, 'in_session');
    assert.equal(policy.providerInstanceChange, 'unsupported');
    assert.equal(policy.contextImport, 'unsupported');
    assert.equal(
      routeChangeMode(
        { runtimeId: 'antigravity_runtime', providerId: 'antigravity_account', modelId: 'gemini-4-neon' },
        { runtimeId: 'antigravity_runtime', providerId: 'antigravity_account', modelId: 'gemini-4-carbon' },
      ),
      'in_session',
    );
  });
});

describe('Phase 2 — U1 provider isolation, U2 Gemini-only filter, and configOptions thought_level', () => {
  beforeEach(() => {
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
  });

  afterEach(() => {
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
    for (const p of getAllProviders()) deleteProvider(p.id);
  });

  it('enforces U1 bidirectional isolation in runtime-compat matrix', () => {
    const agyCompat = getModelCompat({
      modelId: 'gemini-4-neon',
      providerCompat: 'antigravity_account',
    });
    assert.deepEqual(agyCompat.supportedRuntimes, ['antigravity_runtime']);
    assert.ok(agyCompat.unsupportedReasonByRuntime?.claude_code);
    assert.ok(agyCompat.unsupportedReasonByRuntime?.codepilot_runtime);
    assert.ok(agyCompat.unsupportedReasonByRuntime?.codex_runtime);

    const otherTiers: ProviderRuntimeCompat[] = [
      'claude_code_ready',
      'claude_code_verified',
      'claude_code_experimental',
      'openrouter_anthropic_skin',
      'codepilot_only',
      'native_only',
      'codex_account',
      'unknown',
    ];
    for (const tier of otherTiers) {
      const compat = getModelCompat({ modelId: 'gpt-5', providerCompat: tier });
      assert.equal(
        compat.supportedRuntimes?.includes('antigravity_runtime'),
        false,
        `tier "${tier}" must NEVER enter antigravity_runtime`,
      );
      assert.ok(
        compat.unsupportedReasonByRuntime?.antigravity_runtime,
        `tier "${tier}" must include an antigravity_runtime unsupported reason`,
      );
    }
  });

  it('parses cli-models.tsv fixture, drops all non-gemini models (U2), and folds explicit thought variants into canonical base models', () => {
    const tsv = fs.readFileSync(path.join(FIXTURE_DIR, 'cli-models.tsv'), 'utf8');
    const parsed = parseAntigravityModelsOutput(tsv);
    assert.deepEqual(
      parsed.map((m) => m.modelId),
      [
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-hydrogen',
        'gemini-pro-orchestrator-neon',
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon',
      ],
    );
    assert.equal(parsed.find((m) => m.modelId === 'gemini-4-neon')?.name, 'Gemini 4 Neon');
    assert.ok(parsed.every((m) => m.modelId.startsWith('gemini-')));
    assert.equal(parsed.some((m) => m.modelId.includes('claude')), false);
    // Preserves ONLY the exact variant thought levels enumerated by `agy models`,
    // ordered canonically; bare models without variants stay undefined.
    assert.deepEqual(
      parsed.find((m) => m.modelId === 'gemini-4-neon')?.supportedThoughtLevels,
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      parsed.find((m) => m.modelId === 'gemini-4-carbon')?.supportedThoughtLevels,
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      parsed.find((m) => m.modelId === 'gemini-4-hydrogen')?.supportedThoughtLevels,
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.equal(
      parsed.find((m) => m.modelId === 'gemini-pro-orchestrator-neon')?.supportedThoughtLevels,
      undefined,
    );
    assert.equal(
      parsed.find((m) => m.modelId === 'gemini-pro-orchestrator')?.supportedThoughtLevels,
      undefined,
    );
    assert.equal(
      parsed.find((m) => m.modelId === 'gemini-pro-orchestrator-argon')?.supportedThoughtLevels,
      undefined,
    );

    // Counter-example: a model enumerating ONLY low/high variants must NOT
    // synthesize medium or xhigh; a bare model without variants stays undefined.
    const sparseParsed = parseAntigravityModelsOutput([
      'gemini-4-sparse-high\tGemini 4 Sparse (High)',
      'gemini-4-sparse-low\tGemini 4 Sparse (Low)',
      'gemini-4-bare\tGemini 4 Bare',
    ].join('\n'));
    const sparse = sparseParsed.find((m) => m.modelId === 'gemini-4-sparse');
    assert.deepEqual(sparse?.supportedThoughtLevels, ['low', 'high']);
    assert.equal(sparse?.supportedThoughtLevels?.includes('medium'), false);
    assert.equal(sparse?.supportedThoughtLevels?.includes('xhigh'), false);
    assert.equal(
      sparseParsed.find((m) => m.modelId === 'gemini-4-bare')?.supportedThoughtLevels,
      undefined,
    );
  });

  it('filters Claude models out of handshake.ndjson session/new and binds thought_level strictly to active configOptions', () => {
    const open = readHandshakeSessionOpen();
    const models = extractAntigravityModelsFromSessionOpen(open);
    const ids = models.map((m) => m.modelId);

    assert.deepEqual(ids, [
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
      'gemini-pro-orchestrator-neon',
      'gemini-pro-orchestrator',
      'gemini-pro-orchestrator-argon',
    ]);
    assert.equal(ids.includes('claude-opus-5-5'), false);
    assert.equal(ids.includes('claude-sonnet-5-5'), false);

    // Current model (`gemini-4-neon`) carries exact `thought_level` options from configOptions.
    const neon = models.find((m) => m.modelId === 'gemini-4-neon');
    assert.deepEqual(neon?.supportedThoughtLevels, ['low', 'medium', 'high', 'xhigh']);
    // Non-current model (`gemini-4-carbon`) must NOT guess thought_level before configOptions reflects it.
    const carbonBeforeSwitch = models.find((m) => m.modelId === 'gemini-4-carbon');
    assert.equal(carbonBeforeSwitch?.supportedThoughtLevels, undefined);

    // After switching to `gemini-4-carbon` in config-options-and-mode.ndjson, thought_level narrows to 3 values.
    const carbonConfig = readCarbonConfigUpdate();
    const carbonThought = getAntigravityThoughtLevelsForModel(carbonConfig, 'gemini-4-carbon');
    assert.deepEqual(carbonThought?.levels, ['low', 'medium', 'high']);
    assert.equal(getAntigravityThoughtLevelsForModel(carbonConfig, 'gemini-4-neon'), null);
    assert.equal(extractAntigravityModelsFromConfigOptions(carbonConfig).some((m) => m.modelId.includes('claude')), false);
  });

  it('isolates session configOptions per sessionId, expires stale snapshots, and does not block agy models', async () => {
    const open = readHandshakeSessionOpen();
    const carbonConfig = readCarbonConfigUpdate();
    const tsv = fs.readFileSync(path.join(FIXTURE_DIR, 'cli-models.tsv'), 'utf8');
    let cliCalls = 0;
    __setAntigravityModelsFetcherForTest(async () => {
      cliCalls += 1;
      return parseAntigravityModelsOutput(tsv);
    });

    const t0 = Date.now();
    recordAntigravitySessionConfigOptions('session-a', open.configOptions, t0);
    recordAntigravitySessionConfigOptions('session-b', carbonConfig, t0);

    // Session A sees neon's 4 thought levels; Session B sees carbon's 3 thought levels.
    const modelsA = await listAntigravityModels({ sessionId: 'session-a' });
    const modelsB = await listAntigravityModels({ sessionId: 'session-b' });
    assert.deepEqual(
      modelsA.find((m) => m.modelId === 'gemini-4-neon')?.supportedThoughtLevels,
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.equal(modelsA.find((m) => m.modelId === 'gemini-4-carbon')?.supportedThoughtLevels, undefined);
    assert.deepEqual(
      modelsB.find((m) => m.modelId === 'gemini-4-carbon')?.supportedThoughtLevels,
      ['low', 'medium', 'high'],
    );
    assert.equal(modelsB.find((m) => m.modelId === 'gemini-4-neon')?.supportedThoughtLevels, undefined);
    assert.equal(cliCalls, 0);

    // Unscoped catalog lookup (no sessionId) is NOT hijacked by session A/B snapshots and calls `agy models`.
    const catalogModels = await listAntigravityModels();
    assert.equal(cliCalls, 1);
    assert.equal(catalogModels.length, 6);
    assert.deepEqual(
      catalogModels.find((m) => m.modelId === 'gemini-4-neon')?.supportedThoughtLevels,
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      catalogModels.find((m) => m.modelId === 'gemini-4-carbon')?.supportedThoughtLevels,
      ['low', 'medium', 'high'],
    );
    assert.equal(
      catalogModels.find((m) => m.modelId === 'gemini-pro-orchestrator')?.supportedThoughtLevels,
      undefined,
    );

    // Explicit clear & TTL expiration drop the per-session snapshot.
    clearAntigravitySessionConfigOptions('session-a');
    assert.equal(getAntigravitySessionConfigOptions('session-a', t0), null);
    assert.ok(getAntigravitySessionConfigOptions('session-b', t0));
    assert.equal(getAntigravitySessionConfigOptions('session-b', t0 + 5 * 60_000 + 1), null);
  });

  it('rejects manual Claude model IDs, enforces server rollout gate, matches base/variant Gemini models, and classifies unavailable agy in validateRuntimeRoute', async () => {
    assert.equal(isAllowedAntigravityModelId('gemini-4-neon-high'), true);
    assert.equal(isAllowedAntigravityModelId('claude-opus-5-5'), false);
    assert.equal(isAllowedAntigravityModelId('claude-sonnet-5-5-high'), false);

    const open = readHandshakeSessionOpen();
    recordAntigravitySessionConfigOptions('session-route', open.configOptions);

    const prevFlag = process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
    try {
      // With rollout flag OFF, server route validation and global app settings reject antigravity_runtime.
      delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
      const gatedOut = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-4-neon-high',
      });
      assert.deepEqual(gatedOut, { ok: false, code: 'RUNTIME_ROUTE_INCOMPATIBLE' });

      const settingsDenied = await putAppSettingsRoute(
        new NextRequest('http://localhost/api/settings/app', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings: { agent_runtime: 'antigravity_runtime' } }),
        }),
      );
      assert.equal(settingsDenied.status, 400);

      // Enable rollout preview flag for the remaining route checks.
      process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = '1';

      // When `agy` is unavailable or `agy models` fails/times out, report ROUTE_CREDENTIALS_UNAVAILABLE (not INVALID_ROUTE_MODEL).
      const unavailableNull = await validateRuntimeRoute(
        {
          runtimeId: 'antigravity_runtime',
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          modelId: 'gemini-4-neon',
        },
        undefined,
        async () => null,
      );
      assert.deepEqual(unavailableNull, { ok: false, code: 'ROUTE_CREDENTIALS_UNAVAILABLE' });

      const unavailableErr = await validateRuntimeRoute(
        {
          runtimeId: 'antigravity_runtime',
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          modelId: 'gemini-4-neon',
        },
        undefined,
        async () => {
          throw new Error('agy models timed out after 2500ms');
        },
      );
      assert.deepEqual(unavailableErr, { ok: false, code: 'ROUTE_CREDENTIALS_UNAVAILABLE' });

      // Both CLI variant ID (`gemini-4-neon-high`) and session base model ID (`gemini-4-neon`) pass.
      const tsv = fs.readFileSync(path.join(FIXTURE_DIR, 'cli-models.tsv'), 'utf8');
      __setAntigravityModelsFetcherForTest(async () => parseAntigravityModelsOutput(tsv));
      const okVariant = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-4-neon-high',
      });
      assert.equal(okVariant.ok, true);

      const okBase = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-4-neon',
      });
      assert.equal(okBase.ok, true);

      // Arbitrary prefix (`gemini-4`, where `neon` is not a thought suffix) and unknown Gemini IDs fail closed.
      const badPrefix = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-4',
      });
      assert.deepEqual(badPrefix, { ok: false, code: 'INVALID_ROUTE_MODEL' });

      const unknownGemini = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
        modelId: 'gemini-99-nonexistent',
      });
      assert.deepEqual(unknownGemini, { ok: false, code: 'INVALID_ROUTE_MODEL' });

      // Manual Claude model IDs fail closed even when passed directly to route validation.
      for (const claudeId of ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5-high']) {
        const denied = await validateRuntimeRoute(
          {
            runtimeId: 'antigravity_runtime',
            providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
            modelId: claudeId,
          },
          undefined,
          // Even a compromised fetcher that includes Claude cannot bypass the U2 prefix gate.
          async () => ({
            provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
            provider_name: 'Antigravity',
            provider_type: 'antigravity',
            preset_key: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
            protocol: 'antigravity',
            compat: 'antigravity_account',
            models: [{ value: claudeId, label: claudeId }],
          }),
        );
        assert.deepEqual(denied, { ok: false, code: 'INVALID_ROUTE_MODEL' });
      }

      // antigravity_account cannot enter other runtimes.
      for (const otherRuntime of ['claude_code', 'codepilot_runtime', 'codex_runtime'] as const) {
        const res = await validateRuntimeRoute({
          runtimeId: otherRuntime,
          providerId: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
          modelId: 'gemini-4-neon',
        });
        assert.deepEqual(res, { ok: false, code: 'RUNTIME_ROUTE_INCOMPATIBLE' });
      }

      // Other DB providers cannot enter antigravity_runtime.
      const dbProvider = createProvider({
        name: 'DeepSeek',
        provider_type: 'anthropic',
        protocol: 'anthropic',
        preset_key: 'deepseek',
        base_url: 'https://api.deepseek.com/anthropic',
        api_key: 'sk-test-never-sent',
      });
      const thirdPartyIntoAgy = await validateRuntimeRoute({
        runtimeId: 'antigravity_runtime',
        providerId: dbProvider.id,
        modelId: 'deepseek-chat',
      });
      assert.deepEqual(thirdPartyIntoAgy, { ok: false, code: 'RUNTIME_ROUTE_INCOMPATIBLE' });

      const group = await buildAntigravityProviderModelGroup({ sessionId: 'session-route', cacheOnly: true });
      assert.ok(group);
      assert.equal(group.provider_id, ANTIGRAVITY_ACCOUNT_PROVIDER_ID);
      assert.equal(group.compat, 'antigravity_account');
      assert.equal(group.models.some((m) => m.value.includes('claude')), false);
      const neonOption = group.models.find((m) => m.value === 'gemini-4-neon');
      assert.deepEqual(neonOption?.capabilities?.supportedEffortLevels, ['low', 'medium', 'high', 'xhigh']);
    } finally {
      if (prevFlag === undefined) delete process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED;
      else process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED = prevFlag;
    }
  });
});

describe('Phase 2 — Zero-projection capability, compiler, and extension matrices for Antigravity', () => {
  it('marks all CodePilot built-in capabilities unavailable with fixed reason and projects 0 prompts/tools', () => {
    const cells = capabilityMatrixForRuntime('antigravity_runtime');
    assert.ok(cells.length > 0);
    const fixedReason = getRuntimeNoProjectionReason('antigravity_runtime');
    assert.ok(fixedReason);

    for (const cell of cells) {
      assert.equal(cell.status, 'unavailable', `${cell.capabilityId} must be unavailable on antigravity_runtime`);
      assert.deepEqual(cell.toolNames, []);
      assert.equal(cell.statusLine, fixedReason.zh);
      assert.ok(cell.suggestedRuntime, `${cell.capabilityId} should suggest an alternative runtime`);
    }

    const compiled = compileContext({
      sessionId: 'agy-zero-proj',
      workingDirectory: '/tmp/agy-zero-proj',
      runtimeId: 'antigravity_runtime',
      providerId: 'antigravity_account',
      model: 'gemini-4-neon',
      userPrompt: 'hello',
      enabledCapabilities: null,
      assistantMemory: {
        recentEntries: [{ path: '2026-12-02.md', content: 'secret memory' }],
      },
      tokenBudget: { systemPromptMax: 100_000, contextMax: 200_000 },
    });
    assert.equal(compiled.systemPromptText, '');
    assert.equal(compiled.capabilityFragments.length, 0);
    assert.equal(compiled.artifactContracts.length, 0);
    assert.equal(compiled.toolDescriptors.length, 0);
    assert.equal(compiled.memoryFragments.length, 0);
  });

  it('derives not_injected for Antigravity across external MCP, built-in MCP, skills, and CLI tools', () => {
    const fixedReason = getRuntimeNoProjectionReason('antigravity_runtime');
    assert.ok(fixedReason);

    const extMcp = deriveUserMcpMatrix({
      name: 'demo-mcp',
      source: 'global',
      enabled: true,
      activeServerNames: new Set(['demo-mcp']),
    });
    assert.equal(extMcp.antigravity_runtime.state, 'not_injected');
    assert.equal(extMcp.antigravity_runtime.reasonZh, fixedReason.zh);

    const builtinMcp = deriveBuiltinMcpMatrix(BUILTIN_MCP_CATALOG[0]);
    assert.equal(builtinMcp.antigravity_runtime.state, 'not_injected');
    assert.equal(builtinMcp.antigravity_runtime.reasonZh, fixedReason.zh);

    const skill = deriveSkillMatrix({
      name: 'demo-skill',
      filePath: '/tmp/demo/SKILL.md',
      source: 'global',
      enabled: true,
    });
    assert.equal(skill.antigravity_runtime.state, 'not_injected');
    assert.equal(skill.antigravity_runtime.reasonZh, fixedReason.zh);

    const cli = deriveCliToolMatrix({ id: 'rg', enabled: true });
    assert.equal(cli.antigravity_runtime.state, 'not_injected');
    assert.equal(cli.antigravity_runtime.reasonZh, fixedReason.zh);
  });

  it('parses and formats RuntimeSwitchMarker for antigravity_runtime', () => {
    const marker = buildRuntimeSwitchMarker({
      from: 'claude_code',
      to: 'antigravity_runtime',
    });
    assert.deepEqual(parseRuntimeSwitchMarker(marker), {
      from: 'claude_code',
      to: 'antigravity_runtime',
    });
  });
});

describe('Phase 2 — /api/providers/models route enforces U1/U2 and cache-only full catalog', () => {
  beforeEach(() => {
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
  });

  afterEach(() => {
    invalidateAntigravityModelsCache();
    __setAntigravityModelsFetcherForTest(null);
    for (const p of getAllProviders()) deleteProvider(p.id);
  });

  it('serves only Gemini-only antigravity_account for ?runtime=antigravity_runtime and isolates it from other runtimes', async () => {
    createProvider({
      name: 'DeepSeek',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'deepseek',
      base_url: 'https://api.deepseek.com/anthropic',
      api_key: 'sk-test-never-sent',
    });

    const tsv = fs.readFileSync(path.join(FIXTURE_DIR, 'cli-models.tsv'), 'utf8');
    let cliCalls = 0;
    __setAntigravityModelsFetcherForTest(async () => {
      cliCalls += 1;
      return parseAntigravityModelsOutput(tsv);
    });

    // Passive full catalog must stay cache-only and never spawn `agy models`.
    const coldRes = await getProviderModelsRoute(
      new NextRequest('http://localhost/api/providers/models'),
    );
    assert.equal(coldRes.status, 200);
    const coldBody = (await coldRes.json()) as {
      groups: Array<{ provider_id: string; models: Array<{ value: string }> }>;
    };
    assert.equal(cliCalls, 0);
    assert.equal(
      coldBody.groups.some((g) => g.provider_id === ANTIGRAVITY_ACCOUNT_PROVIDER_ID),
      false,
    );

    // Explicit `?runtime=antigravity_runtime` runs the bounded fetcher and drops every non-Antigravity provider.
    const agyRes = await getProviderModelsRoute(
      new NextRequest('http://localhost/api/providers/models?runtime=antigravity_runtime'),
    );
    assert.equal(agyRes.status, 200);
    const agyBody = (await agyRes.json()) as {
      runtime_applied?: string;
      groups: Array<{
        provider_id: string;
        compat?: string;
        models: Array<{
          value: string;
          supportedRuntimes?: string[];
          unsupportedReasonByRuntime?: Record<string, string>;
        }>;
      }>;
    };
    assert.equal(cliCalls, 1);
    assert.equal(agyBody.runtime_applied, 'antigravity_runtime');
    assert.deepEqual(
      agyBody.groups.map((g) => g.provider_id),
      [ANTIGRAVITY_ACCOUNT_PROVIDER_ID],
    );
    const agyModels = agyBody.groups[0].models;
    assert.equal(agyModels.length, 6);
    assert.ok(agyModels.every((m) => m.value.startsWith('gemini-')));
    assert.equal(agyModels.some((m) => m.value.includes('claude')), false);
    assert.ok(agyModels.every((m) => m.supportedRuntimes?.length === 1 && m.supportedRuntimes[0] === 'antigravity_runtime'));

    // Warm full catalog now surfaces antigravity_account from cache with explicit cross-runtime exclusions.
    const warmRes = await getProviderModelsRoute(
      new NextRequest('http://localhost/api/providers/models'),
    );
    const warmBody = (await warmRes.json()) as {
      groups: Array<{
        provider_id: string;
        models: Array<{
          value: string;
          supportedRuntimes?: string[];
          unsupportedReasonByRuntime?: Record<string, string>;
        }>;
      }>;
    };
    assert.equal(cliCalls, 1, 'warm full catalog must not re-invoke fetcher');
    const warmAgy = warmBody.groups.find((g) => g.provider_id === ANTIGRAVITY_ACCOUNT_PROVIDER_ID);
    assert.ok(warmAgy);
    assert.ok(warmAgy.models[0].unsupportedReasonByRuntime?.claude_code);
    assert.ok(warmAgy.models[0].unsupportedReasonByRuntime?.codepilot_runtime);
    assert.ok(warmAgy.models[0].unsupportedReasonByRuntime?.codex_runtime);

    // Other explicit runtimes must never receive antigravity_account.
    for (const rt of ['claude_code', 'codepilot_runtime', 'codex_runtime'] as const) {
      const otherRes = await getProviderModelsRoute(
        new NextRequest(`http://localhost/api/providers/models?runtime=${rt}`),
      );
      const otherBody = (await otherRes.json()) as {
        groups: Array<{ provider_id: string }>;
      };
      assert.equal(
        otherBody.groups.some((g) => g.provider_id === ANTIGRAVITY_ACCOUNT_PROVIDER_ID),
        false,
        `${rt} must never surface antigravity_account`,
      );
    }
  });
});
