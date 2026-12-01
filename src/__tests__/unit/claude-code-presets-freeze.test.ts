import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { VENDOR_PRESETS, type CatalogModel, type VendorPreset } from '@/lib/provider-catalog';
import { categorizeConnectedApiProvider } from '@/lib/provider-grouping';
import { getModelCompat, getProviderCompat } from '@/lib/runtime-compat';
import type { ApiProvider, ProviderRuntimeCompat } from '@/types';

/**
 * Frozen snapshot of vendor preset keys executable under `claude_code` runtime.
 *
 * Decision (2026-12-01, harness-boundary-cleanup Phase 3 / ProviderManagement.md §9):
 * 新增第三方模型只进 CodePilot 运行时，不再新增 Claude Code 第三方预设。
 * Existing presets stay untouched for backward compatibility; do NOT add new
 * third-party presets to this list.
 */
const FROZEN_CLAUDE_CODE_PRESET_KEYS = [
  'anthropic-official',
  'anthropic-thirdparty',
  'bailian',
  'bailian-token-plan-cn',
  'bedrock',
  'deepseek',
  'glm-cn',
  'glm-global',
  'kimi',
  'litellm',
  'minimax-cn',
  'minimax-global',
  'moonshot',
  'ollama',
  'opencode-go-anthropic',
  'openrouter',
  'qwen-token-plan-personal-cn',
  'tokendance',
  'tokendance-anthropic',
  'vertex',
  'volcengine',
  'xiaomi-mimo',
  'xiaomi-mimo-token-plan',
] as const;

const CLAUDE_CODE_CAPABLE_PROVIDER_TIERS = new Set<ProviderRuntimeCompat>([
  'claude_code_ready',
  'claude_code_verified',
  'claude_code_experimental',
  'openrouter_anthropic_skin',
]);

function isPresetExecutableUnderClaudeCode(preset: VendorPreset): boolean {
  const providerCompat = getProviderCompat({
    preset_key: preset.key,
    provider_type: preset.protocol,
    protocol: preset.protocol,
    base_url: preset.baseUrl,
  });

  if (CLAUDE_CODE_CAPABLE_PROVIDER_TIERS.has(providerCompat)) {
    return true;
  }

  const candidateModels: readonly CatalogModel[] = preset.defaultModels.length > 0
    ? preset.defaultModels
    : [{ modelId: 'default', displayName: 'default' }];

  return candidateModels.some((model) => {
    const modelCompat = getModelCompat({
      providerBaseUrl: preset.baseUrl,
      modelId: model.modelId,
      upstreamModelId: model.upstreamModelId,
      providerCompat,
      capabilities: model.capabilities,
    });
    return (
      modelCompat.supportedRuntimes?.includes('claude_code') === true
      || modelCompat.claude_code_compatible === true
    );
  });
}

function collectClaudeCodeExecutablePresets(presets: readonly VendorPreset[]): string[] {
  return presets
    .filter(isPresetExecutableUnderClaudeCode)
    .map((p) => p.key)
    .sort();
}

describe('Claude Code third-party preset freeze (ProviderManagement.md §9)', () => {
  it('locks the exact list of presets executable under claude_code runtime', () => {
    const actual = collectClaudeCodeExecutablePresets(VENDOR_PRESETS);
    const frozen: string[] = [...FROZEN_CLAUDE_CODE_PRESET_KEYS].sort();

    const unexpectedAdditions = actual.filter((k) => !frozen.includes(k));
    const unexpectedRemovals = frozen.filter((k) => !actual.includes(k));

    assert.deepEqual(
      unexpectedAdditions,
      [],
      [
        `发现新增的 Claude Code 可执行预设: ${unexpectedAdditions.join(', ')}。`,
        '决策（docs/guardrails/ProviderManagement.md §9 / harness-boundary-cleanup 阶段 3）：',
        '新增第三方模型只进 CodePilot 运行时，不再新增 Claude Code 第三方预设。',
        '请将新预设配置为 CodePilot 运行时协议（如 openai-compatible / google / xai 等），勿接入 claude_code。',
      ].join('\n'),
    );

    assert.deepEqual(
      unexpectedRemovals,
      [],
      [
        `已有 Claude Code 预设从可执行列表中消失: ${unexpectedRemovals.join(', ')}。`,
        '现有预设应保持兼容性不动；如确需下线，请同步更新冻结快照与 ProviderManagement.md。',
      ].join('\n'),
    );
  });

  it('keeps non-claude_code presets outside the frozen list and free of Claude Code claims', () => {
    const frozenSet = new Set<string>(FROZEN_CLAUDE_CODE_PRESET_KEYS);
    for (const preset of VENDOR_PRESETS) {
      if (preset.protocol === 'openai-compatible' && preset.key !== 'tokendance') {
        assert.equal(
          frozenSet.has(preset.key),
          false,
          `openai-compatible preset "${preset.key}" must not be executable under claude_code`,
        );
      }
      if (!frozenSet.has(preset.key)) {
        assert.doesNotMatch(
          `${preset.description} ${preset.descriptionZh}`,
          /Claude Code/i,
          `non-claude_code preset "${preset.key}" must not advertise Claude Code compatibility`,
        );
      }
    }
  });

  it('keeps provider grouping stable when a provider is renamed (identity resolver, never name)', () => {
    const makeProvider = (overrides: Partial<ApiProvider>): ApiProvider => ({
      id: 'p-1',
      name: 'Original Name',
      provider_type: 'anthropic',
      protocol: 'anthropic',
      preset_key: 'anthropic-official',
      api_key: 'sk-test',
      base_url: 'https://api.anthropic.com',
      extra_env: '{}',
      notes: '',
      is_active: 1,
      sort_order: 0,
      headers_json: '{}',
      env_overrides_json: '',
      role_models_json: '{}',
      options_json: '{}',
      created_at: '',
      updated_at: '',
      ...overrides,
    });

    const cases: Array<{ provider: ApiProvider; renamedTo: string; expected: 'official' | 'codeplan' | 'thirdparty' | 'image' }> = [
      {
        provider: makeProvider({
          name: 'DeepSeek',
          preset_key: 'deepseek',
          provider_type: 'anthropic',
          protocol: 'anthropic',
          base_url: 'https://api.deepseek.com/anthropic',
        }),
        renamedTo: 'My Random Relay Name',
        expected: 'official',
      },
      {
        provider: makeProvider({
          name: 'Kimi Coding Plan',
          preset_key: 'kimi',
          provider_type: 'anthropic',
          protocol: 'anthropic',
          base_url: 'https://api.kimi.com/coding/',
        }),
        renamedTo: 'Anthropic Official Fake Name',
        expected: 'codeplan',
      },
      {
        provider: makeProvider({
          name: 'OpenRouter',
          preset_key: 'openrouter',
          provider_type: 'openrouter',
          protocol: 'openrouter',
          base_url: 'https://openrouter.ai/api',
        }),
        renamedTo: 'DeepSeek Official',
        expected: 'thirdparty',
      },
      {
        provider: makeProvider({
          name: 'Gemini Image',
          preset_key: 'gemini-image',
          provider_type: 'gemini-image',
          protocol: 'gemini-image',
          base_url: '',
        }),
        renamedTo: 'Chat Provider',
        expected: 'image',
      },
    ];

    for (const c of cases) {
      const before = categorizeConnectedApiProvider(c.provider);
      const renamed: ApiProvider = { ...c.provider, name: c.renamedTo };
      const after = categorizeConnectedApiProvider(renamed);
      assert.equal(before, c.expected);
      assert.equal(after, before, `renaming "${c.provider.name}" -> "${c.renamedTo}" must not change group`);
    }
  });
});
