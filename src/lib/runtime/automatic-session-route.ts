import {
  getActiveProvider,
  getAllProviders,
  getDefaultProviderId,
  getLatestSessionByWorkingDirectory,
  getProvider,
  getSetting,
} from '@/lib/db';
import type { ApiProvider } from '@/types';
import { getActiveChatRuntime } from '@/lib/chat-runtime';
import { resolveProviderForSession } from '@/lib/provider-resolver';
import {
  assertProviderCallAllowed,
  getProviderUsagePolicy,
  type ProviderCallScene,
} from '@/lib/provider-call-policy';
import { getModelCompat, getProviderCompat } from '@/lib/runtime-compat';
import { listManagedVirtualProviderModelGroups } from '@/lib/managed-virtual-provider-models';
import type { SessionRouteIdentity } from '@/lib/db';
import { isRuntimeId, type RuntimeId } from './runtime-id';
import {
  isRuntimeCallSceneAllowed,
  requireRuntimeRegistration,
  RuntimeCallSceneBlockedError,
} from './runtime-catalog';
import { getRuntime } from '@/lib/runtime';

export const ASSISTANT_PROVIDER_ID_SETTING = 'assistant_provider_id';
export const ASSISTANT_MODEL_SETTING = 'assistant_model';

export const ASSISTANT_CALL_SCENES: ReadonlySet<ProviderCallScene> = new Set([
  'user_onboarding',
  'user_checkin',
  'assistant_heartbeat',
]);

export function isAssistantCallScene(scene: ProviderCallScene): boolean {
  return ASSISTANT_CALL_SCENES.has(scene);
}

export type AutomaticSessionRouteErrorCode =
  | 'NO_CODEPILOT_PROVIDER'
  | 'PROVIDER_POLICY_BLOCKED'
  | 'ROUTE_UNAVAILABLE';

export class AutomaticSessionRouteError extends Error {
  readonly code: AutomaticSessionRouteErrorCode;
  readonly providerId?: string;
  readonly providerName?: string;
  readonly presetKey?: string | null;

  constructor(
    code: AutomaticSessionRouteErrorCode,
    message: string,
    details?: {
      providerId?: string;
      providerName?: string;
      presetKey?: string | null;
    },
  ) {
    super(message);
    this.name = 'AutomaticSessionRouteError';
    this.code = code;
    this.providerId = details?.providerId;
    this.providerName = details?.providerName;
    this.presetKey = details?.presetKey;
  }
}

export interface AssistantRuntimeInspection {
  runtimeId: 'codepilot_runtime';
  status: 'ready' | 'no_provider' | 'interactive_only';
  source: 'session' | 'setting' | 'resolved' | 'none';
  sessionId: string | null;
  providerId: string | null;
  providerName: string | null;
  modelId: string | null;
  modelDisplayName: string | null;
  presetKey: string | null;
}

interface ResolvedCodePilotCandidate {
  providerId: string;
  providerName: string;
  modelId: string;
  modelDisplayName: string;
  usagePolicy: 'general' | 'interactive_only';
  presetKey: string | null;
  provider?: ApiProvider;
}

export function isHarnessOnlyProviderId(providerId: string | undefined | null): boolean {
  return providerId === 'env'
    || providerId === 'codex_account'
    || providerId === 'antigravity_account';
}

function resolveCodePilotCandidate(
  providerId: string | undefined,
  preferredModelId?: string,
): ResolvedCodePilotCandidate | null {
  if (!providerId || isHarnessOnlyProviderId(providerId)) return null;

  // Managed virtual providers (ChatGPT OAuth, Grok Build OAuth) are allowed in
  // CodePilot Runtime when authenticated.
  if (providerId === 'openai-oauth' || providerId === 'xai-oauth') {
    const virtual = listManagedVirtualProviderModelGroups().find(g => g.providerId === providerId);
    if (!virtual) return null;
    const compatibleModels = virtual.models.filter((m) => {
      const compat = getModelCompat({
        modelId: m.modelId,
        upstreamModelId: m.upstreamModelId,
        providerCompat: virtual.compat,
        capabilities: m.capabilities,
      });
      return !compat.media && (compat.supportedRuntimes?.includes('codepilot_runtime') ?? false);
    });
    if (compatibleModels.length === 0) return null;
    const picked = (preferredModelId
      ? compatibleModels.find(m => m.modelId === preferredModelId || m.upstreamModelId === preferredModelId)
      : undefined) ?? compatibleModels[0];
    return {
      providerId: virtual.providerId,
      providerName: virtual.providerName,
      modelId: picked.modelId,
      modelDisplayName: picked.displayName || picked.modelId,
      usagePolicy: 'general',
      presetKey: virtual.presetKey,
    };
  }

  const dbProvider = getProvider(providerId);
  if (!dbProvider) return null;

  const providerCompat = getProviderCompat(dbProvider);
  if (providerCompat === 'media_only') return null;

  // Inspection-only resolution (no callScene so policy observer stays at 0 hits).
  const resolved = resolveProviderForSession(
    {
      provider_id: dbProvider.id,
      model: preferredModelId || '',
      requestProviderId: dbProvider.id,
      ...(preferredModelId ? { requestModel: preferredModelId } : {}),
    },
    { runtime: 'codepilot_runtime' },
  );
  if (resolved.invalidReason || !resolved.hasCredentials || !resolved.provider) {
    return null;
  }

  const isModelCodePilotCompatible = (
    modelId: string,
    upstreamModelId?: string,
    capabilities?: Parameters<typeof getModelCompat>[0]['capabilities'],
  ): boolean => {
    const compat = getModelCompat({
      providerBaseUrl: dbProvider.base_url,
      modelId,
      upstreamModelId,
      providerCompat,
      capabilities,
    });
    return !compat.media && (compat.supportedRuntimes?.includes('codepilot_runtime') ?? false);
  };

  const compatibleCatalogModels = resolved.availableModels.filter(m =>
    isModelCodePilotCompatible(m.modelId, m.upstreamModelId, m.capabilities),
  );

  let pickedModelId: string | undefined;
  let pickedDisplayName: string | undefined;

  if (preferredModelId) {
    const exactMatch = compatibleCatalogModels.find(
      m => m.modelId === preferredModelId || m.upstreamModelId === preferredModelId,
    );
    if (exactMatch) {
      pickedModelId = exactMatch.modelId;
      pickedDisplayName = exactMatch.displayName || exactMatch.modelId;
    } else if (
      compatibleCatalogModels.length === 0
      && resolved.availableModels.length === 0
      && isModelCodePilotCompatible(preferredModelId)
    ) {
      pickedModelId = preferredModelId;
      pickedDisplayName = preferredModelId;
    }
  }

  if (!pickedModelId && resolved.model) {
    const resolvedMatch = compatibleCatalogModels.find(m => m.modelId === resolved.model);
    if (resolvedMatch) {
      pickedModelId = resolvedMatch.modelId;
      pickedDisplayName = resolvedMatch.displayName || resolvedMatch.modelId;
    }
  }

  if (!pickedModelId && compatibleCatalogModels.length > 0) {
    pickedModelId = compatibleCatalogModels[0].modelId;
    pickedDisplayName = compatibleCatalogModels[0].displayName || compatibleCatalogModels[0].modelId;
  }

  if (!pickedModelId) return null;

  return {
    providerId: dbProvider.id,
    providerName: dbProvider.name,
    modelId: pickedModelId,
    modelDisplayName: pickedDisplayName || pickedModelId,
    usagePolicy: getProviderUsagePolicy(dbProvider),
    presetKey: dbProvider.preset_key || null,
    provider: dbProvider,
  };
}

function resolveAssistantCandidate(opts: {
  providerId?: string;
  modelId?: string;
  preferBackgroundAllowed?: boolean;
} = {}): { candidate: ResolvedCodePilotCandidate; source: 'setting' | 'resolved' } | null {
  // 1. Explicit caller override (only when compatible with CodePilot Runtime).
  if (opts.providerId && !isHarnessOnlyProviderId(opts.providerId)) {
    const explicit = resolveCodePilotCandidate(opts.providerId, opts.modelId);
    if (explicit) return { candidate: explicit, source: 'resolved' };
  }

  // 2. Explicit assistant runtime preference configured in Settings > Assistant.
  const configuredAssistantProvider = getSetting(ASSISTANT_PROVIDER_ID_SETTING)?.trim() || '';
  const configuredAssistantModel = getSetting(ASSISTANT_MODEL_SETTING)?.trim() || '';
  if (configuredAssistantProvider) {
    const fromAssistantSetting = resolveCodePilotCandidate(
      configuredAssistantProvider,
      configuredAssistantModel || undefined,
    );
    if (fromAssistantSetting) return { candidate: fromAssistantSetting, source: 'setting' };
  }

  // 3. Global default provider (if it is not a harness-only account and works in CodePilot Runtime).
  const defaultProviderId = getDefaultProviderId();
  const globalDefaultModel = getSetting('global_default_model') || '';
  const globalDefaultProvider = getSetting('global_default_model_provider') || '';
  if (defaultProviderId && !isHarnessOnlyProviderId(defaultProviderId)) {
    const preferredModel = globalDefaultModel && globalDefaultProvider === defaultProviderId
      ? globalDefaultModel
      : undefined;
    const fromDefault = resolveCodePilotCandidate(defaultProviderId, preferredModel);
    if (fromDefault) return { candidate: fromDefault, source: 'resolved' };
  }

  // 4. Active DB provider (legacy single-active selection).
  const activeProvider = getActiveProvider();
  if (activeProvider) {
    const fromActive = resolveCodePilotCandidate(activeProvider.id);
    if (fromActive) return { candidate: fromActive, source: 'resolved' };
  }

  // 5. Fallback scan across all configured DB providers + authenticated managed virtual providers.
  const candidates: ResolvedCodePilotCandidate[] = [];
  for (const p of getAllProviders()) {
    const c = resolveCodePilotCandidate(p.id);
    if (c) candidates.push(c);
  }
  for (const v of listManagedVirtualProviderModelGroups()) {
    const c = resolveCodePilotCandidate(v.providerId);
    if (c) candidates.push(c);
  }

  if (candidates.length === 0) return null;

  if (opts.preferBackgroundAllowed) {
    const generalCandidate = candidates.find(c => c.usagePolicy !== 'interactive_only');
    if (generalCandidate) return { candidate: generalCandidate, source: 'resolved' };
  }
  return { candidate: candidates[0], source: 'resolved' };
}

/**
 * Pure, side-effect-free inspection of the assistant's effective CodePilot Runtime
 * provider/model. Never creates sessions, never calls providers, and never trips
 * the provider call policy observer (0 boundary hits).
 */
export function inspectAssistantRuntimeRoute(
  workspacePath?: string | null,
): AssistantRuntimeInspection {
  const effectiveWorkspace = workspacePath ?? getSetting('assistant_workspace_path') ?? null;

  if (effectiveWorkspace) {
    const existing = getLatestSessionByWorkingDirectory(effectiveWorkspace, {
      includeSources: ['user'],
      runtimePins: ['codepilot_runtime'],
      boundOnly: true,
    });
    if (existing && existing.provider_id && existing.model && !isHarnessOnlyProviderId(existing.provider_id)) {
      const validated = resolveCodePilotCandidate(existing.provider_id, existing.model);
      if (validated) {
        return {
          runtimeId: 'codepilot_runtime',
          status: validated.usagePolicy === 'interactive_only' ? 'interactive_only' : 'ready',
          source: 'session',
          sessionId: existing.id,
          providerId: validated.providerId,
          providerName: validated.providerName,
          modelId: validated.modelId,
          modelDisplayName: validated.modelDisplayName,
          presetKey: validated.presetKey,
        };
      }
      return {
        runtimeId: 'codepilot_runtime',
        status: 'no_provider',
        source: 'session',
        sessionId: existing.id,
        providerId: null,
        providerName: null,
        modelId: null,
        modelDisplayName: null,
        presetKey: null,
      };
    }
  }

  const resolved = resolveAssistantCandidate({ preferBackgroundAllowed: true });
  if (!resolved) {
    return {
      runtimeId: 'codepilot_runtime',
      status: 'no_provider',
      source: 'none',
      sessionId: null,
      providerId: null,
      providerName: null,
      modelId: null,
      modelDisplayName: null,
      presetKey: null,
    };
  }

  const { candidate, source } = resolved;
  return {
    runtimeId: 'codepilot_runtime',
    status: candidate.usagePolicy === 'interactive_only' ? 'interactive_only' : 'ready',
    source,
    sessionId: null,
    providerId: candidate.providerId,
    providerName: candidate.providerName,
    modelId: candidate.modelId,
    modelDisplayName: candidate.modelDisplayName,
    presetKey: candidate.presetKey,
  };
}

/**
 * Freeze the current defaults at automatic-session creation time.
 * Background execution consumes this stored identity later; it never resolves
 * a fresh global default at tick time.
 *
 * Assistant scenes (`user_onboarding`, `user_checkin`, `assistant_heartbeat`)
 * are pinned to `codepilot_runtime` and never fall back to `claude_code` or
 * `codex_runtime` (or harness-only accounts `env` / `codex_account`).
 * Non-assistant scenes (`bridge`, `scheduled_task`, `interactive_chat`) keep
 * following `overrides.runtimeId || getActiveChatRuntime()`.
 */
function resolveNonAntigravityBridgeRuntimeForProvider(
  providerId: string,
  modelId?: string,
): RuntimeId {
  let supported: RuntimeId[];
  if (providerId === 'codex_account') {
    supported = ['codex_runtime'];
  } else if (providerId === 'env') {
    supported = ['claude_code'];
  } else if (providerId === 'openai-oauth' || providerId === 'xai-oauth') {
    supported = ['codepilot_runtime'];
  } else {
    const provider = getProvider(providerId);
    if (!provider) {
      throw new AutomaticSessionRouteError(
        'ROUTE_UNAVAILABLE',
        `桥接设置指定的服务商不可用（${providerId}），请在桥接设置里重新选择服务商`,
      );
    }
    const providerCompat = getProviderCompat(provider);
    const modelCompat = getModelCompat({
      modelId: modelId || '',
      providerCompat,
      providerBaseUrl: provider.base_url,
    });
    supported = (modelCompat.supportedRuntimes ?? []).filter(isRuntimeId);
  }

  const bridgeAllowed = supported.filter(
    (rt) => rt !== 'antigravity_runtime' && isRuntimeCallSceneAllowed(rt, 'bridge'),
  );
  if (bridgeAllowed.length === 0) {
    throw new AutomaticSessionRouteError(
      'ROUTE_UNAVAILABLE',
      '桥接设置指定的服务商没有可用于 IM 的运行时，请在桥接设置里选择其他服务商',
    );
  }

  const cliEnabled = getSetting('cli_enabled') !== 'false';
  const claudeAvailable = Boolean(getRuntime('claude-code-sdk')?.isAvailable());
  const preferredOrder: readonly RuntimeId[] =
    cliEnabled && claudeAvailable
      ? ['claude_code', 'codepilot_runtime', 'codex_runtime']
      : ['codepilot_runtime', 'claude_code', 'codex_runtime'];

  for (const candidate of preferredOrder) {
    if (!bridgeAllowed.includes(candidate)) continue;
    const driverId = requireRuntimeRegistration(candidate).driverId;
    if (getRuntime(driverId)?.isAvailable()) return candidate;
  }
  for (const candidate of preferredOrder) {
    if (bridgeAllowed.includes(candidate)) return candidate;
  }
  return bridgeAllowed[0];
}

export function resolveAutomaticSessionRoute(
  callScene: ProviderCallScene,
  overrides: { runtimeId?: RuntimeId; providerId?: string; modelId?: string } = {},
): SessionRouteIdentity {
  if (isAssistantCallScene(callScene)) {
    const resolved = resolveAssistantCandidate({
      providerId: overrides.providerId,
      modelId: overrides.modelId,
      preferBackgroundAllowed: callScene === 'assistant_heartbeat',
    });
    if (!resolved) {
      throw new AutomaticSessionRouteError(
        'NO_CODEPILOT_PROVIDER',
        'Assistant requires a configured provider compatible with CodePilot Runtime. Claude Code and Codex accounts are not used for the assistant.',
      );
    }
    const { candidate } = resolved;
    if (callScene === 'assistant_heartbeat' && candidate.usagePolicy === 'interactive_only') {
      throw new AutomaticSessionRouteError(
        'PROVIDER_POLICY_BLOCKED',
        `Provider "${candidate.providerName}" is limited to interactive use and cannot be used for assistant heartbeat.`,
        {
          providerId: candidate.providerId,
          providerName: candidate.providerName,
          presetKey: candidate.presetKey,
        },
      );
    }
    assertProviderCallAllowed(candidate.provider, callScene);
    return {
      runtimeId: 'codepilot_runtime',
      providerId: candidate.providerId,
      modelId: candidate.modelId,
    };
  }

  const configuredGlobalRuntime = getSetting('agent_runtime');
  // U6: IM bridge never runs on Antigravity. Check global `agent_runtime`
  // BEFORE calling `getActiveChatRuntime()` (which invokes `resolveRuntime()`
  // and fails closed under D6 when `agy` is unavailable) so IM users always
  // receive the actionable bridge message and can configure another provider
  // in Bridge Settings.
  let runtimeId: RuntimeId;
  if (callScene === 'bridge') {
    if (
      overrides.runtimeId === 'antigravity_runtime'
      || overrides.providerId === 'antigravity_account'
      || (!overrides.runtimeId && !overrides.providerId && configuredGlobalRuntime === 'antigravity_runtime')
    ) {
      throw new AutomaticSessionRouteError(
        'ROUTE_UNAVAILABLE',
        'IM 不支持 Antigravity，请在桥接设置里选择其他服务商',
      );
    }
    if (!overrides.runtimeId && overrides.providerId && configuredGlobalRuntime === 'antigravity_runtime') {
      runtimeId = resolveNonAntigravityBridgeRuntimeForProvider(
        overrides.providerId,
        overrides.modelId,
      );
    } else {
      runtimeId = overrides.runtimeId || getActiveChatRuntime();
    }
  } else {
    runtimeId =
      overrides.runtimeId
      || (configuredGlobalRuntime === 'antigravity_runtime'
        ? 'antigravity_runtime'
        : getActiveChatRuntime());
  }
  // U7 / D4 / pre-Phase 7 gate: check runtime's declared `allowedCallScenes`.
  if (
    !isRuntimeCallSceneAllowed(runtimeId, callScene)
    || overrides.providerId === 'antigravity_account'
  ) {
    const blocked = new RuntimeCallSceneBlockedError(
      overrides.providerId === 'antigravity_account' ? 'antigravity_runtime' : runtimeId,
      callScene,
    );
    throw new AutomaticSessionRouteError(
      'ROUTE_UNAVAILABLE',
      blocked.message,
    );
  }
  const configuredProviderId = overrides.providerId
    || (runtimeId === 'codex_runtime' ? 'codex_account' : getDefaultProviderId())
    || (runtimeId === 'claude_code' ? 'env' : '');
  const configuredModelId = overrides.modelId
    || getSetting('global_default_model')
    || getSetting('default_model')
    || '';
  const resolved = resolveProviderForSession({
    provider_id: configuredProviderId,
    model: configuredModelId,
  }, { runtime: runtimeId, callScene });
  const providerId = configuredProviderId || resolved.provider?.id || '';
  const modelId = configuredModelId || resolved.model || '';
  if (resolved.invalidReason || !providerId || !modelId || !resolved.hasCredentials) {
    throw new AutomaticSessionRouteError(
      'ROUTE_UNAVAILABLE',
      `Automatic session route is unavailable${resolved.invalidReason ? `: ${resolved.invalidReason}` : ''}`,
    );
  }
  return { runtimeId, providerId, modelId };
}
