import { resolveProviderPresetIdentity } from '@/lib/provider-catalog';
import type { ApiProvider } from '@/types';

export const OFFICIAL_DIRECT_API_KEYS = new Set([
  'anthropic-official', 'deepseek', 'xai', 'bedrock', 'vertex', 'google-ai-studio',
]);

export const CODING_PLAN_KEYS = new Set([
  'glm-cn', 'glm-global', 'kimi', 'moonshot',
  'minimax-cn', 'minimax-global', 'volcengine',
  'xiaomi-mimo', 'xiaomi-mimo-token-plan',
  'bailian', 'qwen-token-plan-personal-cn', 'bailian-token-plan-cn',
  'cline-pass', 'opencode-go-openai', 'opencode-go-anthropic',
]);

export type ConnectedApiProviderBucket = 'official' | 'codeplan' | 'thirdparty' | 'image';

/**
 * Categorize a DB API provider into one of the API Providers sub-groups.
 * Uses only the shared preset identity resolver + `provider_type` — never
 * `provider.name`, so renaming a provider never changes its group.
 */
export function categorizeConnectedApiProvider(
  p: Pick<ApiProvider, 'preset_key' | 'provider_type' | 'protocol' | 'base_url'>,
): ConnectedApiProviderBucket {
  if (p.provider_type === 'gemini-image' || p.provider_type === 'openai-image') {
    return 'image';
  }
  const identity = resolveProviderPresetIdentity(p);
  if (
    identity.status === 'ambiguous'
    && identity.candidateKeys.every(key => CODING_PLAN_KEYS.has(key))
  ) {
    return 'codeplan';
  }
  if (identity.status !== 'resolved') return 'thirdparty';
  const key = identity.preset.key;
  if (OFFICIAL_DIRECT_API_KEYS.has(key)) return 'official';
  if (CODING_PLAN_KEYS.has(key)) return 'codeplan';
  return 'thirdparty';
}
