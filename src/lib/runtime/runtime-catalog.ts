/**
 * Compile-time Runtime registration catalog.
 *
 * The chat/database wire keeps the existing three stable IDs, while every
 * consumer derives ordering, labels and driver mapping from this catalog.
 * Adding a Runtime is therefore a registration change instead of another
 * hand-written union/switch. Runtime implementations are still bundled and
 * explicitly registered; this is not a dynamic third-party code loader.
 */

import {
  PROVIDER_CALL_SCENES,
  type ProviderCallScene,
} from '@/lib/provider-call-policy';

export type RuntimeExposureKey =
  | 'claudecode_sdk'
  | 'native'
  | 'codex_proxy'
  | 'antigravity_acp';

export type RuntimeBrandIcon = 'anthropic' | 'codepilot' | 'openai' | 'antigravity';

export interface RuntimeRegistration {
  readonly id: string;
  readonly displayName: {
    readonly zh: string;
    readonly en: string;
  };
  readonly integrationLevel: 'bridge' | 'full';
  readonly driverId: string;
  readonly exposureKey: RuntimeExposureKey;
  readonly projectionModes: readonly (
    | 'context'
    | 'mcp_descriptor'
    | 'skill_descriptor'
    | 'asset_reference'
  )[];
  /**
   * Required when `projectionModes` is empty: explains to users and contract
   * tests why CodePilot does not project its built-in capabilities/extensions
   * into this runtime.
   */
  readonly noProjectionReason?: {
    readonly zh: string;
    readonly en: string;
  };
  readonly translationKeys: {
    readonly label: string;
    readonly description: string;
  };
  readonly icon: RuntimeBrandIcon;
  /**
   * Whether the runtime is ready to appear in user-facing chat/model pickers.
   * Runtimes whose turn execution is still under phased rollout set this to
   * `false` so users cannot pick a half-wired option in production builds.
   */
  readonly exposedInPicker: boolean;
  /**
   * Call scenes this runtime accepts (U7: single source of truth checked at
   * runtime entrypoints instead of scattering per-caller `if` checks).
   */
  readonly allowedCallScenes: readonly ProviderCallScene[];
  readonly packagedRegistration: 'explicit';
}

export const BUILTIN_RUNTIME_REGISTRATIONS = [
  {
    id: 'claude_code',
    displayName: { zh: 'Claude Code', en: 'Claude Code' },
    integrationLevel: 'bridge',
    driverId: 'claude-code-sdk',
    exposureKey: 'claudecode_sdk',
    projectionModes: ['context', 'mcp_descriptor', 'skill_descriptor', 'asset_reference'],
    translationKeys: {
      label: 'runtimeSelector.claudeCode',
      description: 'runtimeSelector.claudeCodeDesc',
    },
    icon: 'anthropic',
    exposedInPicker: true,
    allowedCallScenes: PROVIDER_CALL_SCENES,
    packagedRegistration: 'explicit',
  },
  {
    id: 'codepilot_runtime',
    displayName: { zh: 'CodePilot', en: 'CodePilot' },
    integrationLevel: 'full',
    driverId: 'native',
    exposureKey: 'native',
    projectionModes: ['context', 'mcp_descriptor', 'skill_descriptor', 'asset_reference'],
    translationKeys: {
      label: 'runtimeSelector.codepilotRuntime',
      description: 'runtimeSelector.codepilotRuntimeDesc',
    },
    icon: 'codepilot',
    exposedInPicker: true,
    allowedCallScenes: PROVIDER_CALL_SCENES,
    packagedRegistration: 'explicit',
  },
  {
    id: 'codex_runtime',
    displayName: { zh: 'Codex', en: 'Codex' },
    integrationLevel: 'bridge',
    driverId: 'codex_runtime',
    exposureKey: 'codex_proxy',
    projectionModes: ['context', 'mcp_descriptor', 'skill_descriptor', 'asset_reference'],
    translationKeys: {
      label: 'runtimeSelector.codexRuntime',
      description: 'runtimeSelector.codexRuntimeDesc',
    },
    icon: 'openai',
    exposedInPicker: true,
    allowedCallScenes: PROVIDER_CALL_SCENES,
    packagedRegistration: 'explicit',
  },
  {
    id: 'antigravity_runtime',
    displayName: { zh: 'Antigravity', en: 'Antigravity' },
    integrationLevel: 'bridge',
    driverId: 'antigravity_runtime',
    exposureKey: 'antigravity_acp',
    projectionModes: [],
    noProjectionReason: {
      zh: 'Antigravity 运行时不注入 CodePilot 记忆、小组件、任务与通知、媒体生成、MCP 或 Skill；你在 agy 中配置的扩展由 agy 自行加载。',
      en: 'Antigravity Runtime does not inject CodePilot memory, widgets, tasks, media generation, MCP servers, or skills; extensions configured in agy continue to load natively.',
    },
    translationKeys: {
      label: 'runtimeSelector.antigravityRuntime',
      description: 'runtimeSelector.antigravityRuntimeDesc',
    },
    icon: 'antigravity',
    // Phase 6b: exposed across platforms (Windows/Linux carry a beta notice).
    exposedInPicker: true,
    // U6/U7/D4: v1 accepts interactive chat only; Phase 7 will add `scheduled_task`.
    allowedCallScenes: ['interactive_chat'],
    packagedRegistration: 'explicit',
  },
] as const satisfies readonly RuntimeRegistration[];

export type RegisteredRuntimeId =
  (typeof BUILTIN_RUNTIME_REGISTRATIONS)[number]['id'];

export type BuiltinRuntimeRegistration =
  (typeof BUILTIN_RUNTIME_REGISTRATIONS)[number];

export function getRuntimeRegistration(
  id: unknown,
): BuiltinRuntimeRegistration | undefined {
  if (typeof id !== 'string') return undefined;
  return BUILTIN_RUNTIME_REGISTRATIONS.find((entry) => entry.id === id);
}

export function requireRuntimeRegistration(
  id: unknown,
): BuiltinRuntimeRegistration {
  const registration = getRuntimeRegistration(id);
  if (!registration) {
    throw new Error(`Runtime "${String(id)}" is not registered.`);
  }
  return registration;
}

export function getRuntimeDisplayName(
  id: RegisteredRuntimeId,
  language: 'zh' | 'en',
): string {
  return requireRuntimeRegistration(id).displayName[language];
}

/**
 * Whether CodePilot projects its own capabilities (prompts, MCP tools, skills,
 * assets) into this runtime. Runtimes with `projectionModes: []` operate
 * strictly through their own harness without CodePilot capability injection.
 */
export function runtimeProjectsCodePilotCapabilities(
  id: RegisteredRuntimeId,
): boolean {
  return requireRuntimeRegistration(id).projectionModes.length > 0;
}

/** Registrations that participate in CodePilot capability projection. */
export function getProjectingRuntimeRegistrations(): readonly BuiltinRuntimeRegistration[] {
  return BUILTIN_RUNTIME_REGISTRATIONS.filter((entry) => entry.projectionModes.length > 0);
}

export function getRuntimeNoProjectionReason(
  id: RegisteredRuntimeId,
): { readonly zh: string; readonly en: string } | undefined {
  const reg: RuntimeRegistration = requireRuntimeRegistration(id);
  return reg.noProjectionReason;
}

const runtimeRolloutOverridesForTest = new Map<RegisteredRuntimeId, boolean>();

/**
 * Test-only hook to simulate rollout-disabled (or enabled) states even when a
 * runtime has `exposedInPicker: true`. Pass `null` to restore catalog behavior.
 */
export function __setRuntimeRolloutOverrideForTest(
  id: RegisteredRuntimeId,
  enabled: boolean | null,
): void {
  if (enabled === null) {
    runtimeRolloutOverridesForTest.delete(id);
  } else {
    runtimeRolloutOverridesForTest.set(id, enabled);
  }
}

/**
 * Whether a runtime is currently enabled for user-facing selection and HTTP
 * execution. Runtimes with `exposedInPicker: false` stay gated on BOTH client
 * pickers and server HTTP endpoints until their rollout completes; developers
 * can opt in locally via `NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED=1`.
 */
export function isRuntimeRolloutEnabled(id: RegisteredRuntimeId): boolean {
  const entry = requireRuntimeRegistration(id);
  const testOverride = runtimeRolloutOverridesForTest.get(entry.id);
  if (testOverride !== undefined) return testOverride;
  if (entry.exposedInPicker) return true;
  return (
    entry.id === 'antigravity_runtime'
    && process.env.NEXT_PUBLIC_ANTIGRAVITY_RUNTIME_ENABLED === '1'
  );
}

/**
 * Runtime IDs shown in user-facing pickers (RuntimeSelector & composer model
 * picker). Derived from `isRuntimeRolloutEnabled` so client and server share
 * a single source of truth.
 */
export function getPickerVisibleRuntimeIds(): readonly RegisteredRuntimeId[] {
  return BUILTIN_RUNTIME_REGISTRATIONS
    .filter((entry) => isRuntimeRolloutEnabled(entry.id))
    .map((entry) => entry.id);
}

export class RuntimeCallSceneBlockedError extends Error {
  readonly code = 'RUNTIME_CALL_SCENE_UNSUPPORTED' as const;
  readonly runtimeId: RegisteredRuntimeId;
  readonly callScene: ProviderCallScene | 'unknown';

  constructor(
    runtimeId: RegisteredRuntimeId,
    callScene: ProviderCallScene | 'unknown',
    message?: string,
  ) {
    const displayName = getRuntimeDisplayName(runtimeId, 'zh');
    const defaultMessage =
      callScene === 'bridge'
        ? `IM 不支持 ${displayName} 会话，请在桥接设置里选择其他服务商或绑定其他运行时的聊天。`
        : callScene === 'scheduled_task'
          ? `${displayName} 运行时暂不支持定时任务。`
          : callScene === 'unknown'
            ? `${displayName} 运行时必须明确指定调用场景才能执行。`
            : `${displayName} 运行时不支持在调用场景 "${callScene}" 下执行。`;
    super(message || defaultMessage);
    this.name = 'RuntimeCallSceneBlockedError';
    this.runtimeId = runtimeId;
    this.callScene = callScene;
  }
}

export function driverIdToRegisteredRuntimeId(
  driverId: string,
): RegisteredRuntimeId | undefined {
  return BUILTIN_RUNTIME_REGISTRATIONS.find(
    (entry) => entry.driverId === driverId || entry.id === driverId,
  )?.id;
}

export function isRuntimeCallSceneAllowed(
  id: RegisteredRuntimeId,
  callScene: ProviderCallScene,
): boolean {
  const reg: RuntimeRegistration = requireRuntimeRegistration(id);
  return reg.allowedCallScenes.includes(callScene);
}

/**
 * Shared runtime entry gate (U7): every runtime declares its accepted
 * `callScene` set in `runtime-catalog.ts`, and execution entrypoints enforce
 * it fail-closed without switching runtimes.
 */
export function assertRuntimeCallSceneAllowed(
  id: RegisteredRuntimeId,
  callScene: ProviderCallScene | undefined,
): void {
  if (!callScene) {
    const reg: RuntimeRegistration = requireRuntimeRegistration(id);
    if (reg.allowedCallScenes.length < PROVIDER_CALL_SCENES.length) {
      throw new RuntimeCallSceneBlockedError(id, 'unknown');
    }
    return;
  }
  if (!isRuntimeCallSceneAllowed(id, callScene)) {
    throw new RuntimeCallSceneBlockedError(id, callScene);
  }
}

/**
 * Packaged startup gate. Call this after concrete drivers are registered.
 * An entry in the user-facing catalog without a bundled driver is a build
 * error, never an option that silently falls back to a different Runtime.
 */
export function assertPackagedRuntimeDrivers(
  hasDriver: (driverId: string) => boolean,
): void {
  for (const registration of BUILTIN_RUNTIME_REGISTRATIONS) {
    if (!hasDriver(registration.driverId)) {
      throw new Error(
        `Registered Runtime "${registration.id}" is missing packaged driver `
        + `"${registration.driverId}".`,
      );
    }
  }
}
