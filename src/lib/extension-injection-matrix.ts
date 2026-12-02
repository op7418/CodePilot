/**
 * Runtime Injection Matrix & Recorded Active Turn Mounts.
 *
 * Every matrix cell is derived directly from the real runtime loaders and
 * capability contracts — zero parallel hand-written lookup tables:
 *   - External MCP:
 *       * CodePilot Native: `loadAllMcpServers()` + `loadProjectMcpServers(cwd)`
 *       * Claude Code: `loadAllMcpServers()` + `loadProjectMcpServers(cwd)` + `loadDisabledMcpServerNames(cwd)`
 *       * Codex: `CODEX_INJECTS_USER_CLAUDE_MCP` (shared with `codex/runtime.ts`)
 *   - Built-in MCP:
 *       * Claude Code & CodePilot Native: `HARNESS_CAPABILITIES` + `requireRuntimeRegistration(id).exposureKey`
 *       * Codex: `CODEX_BUILTIN_MCP_SERVERS` (`catalogName` on each server entry) + `HARNESS_CAPABILITIES`
 *   - Skills:
 *       * CodePilot Native: `discoverSkills(cwd)` vs `discoverSkills(cwd, { includeDisabled: true })`
 *       * Claude Code: `getClaudeSdkSkillRoots(cwd)` (matching `settingSources`) + plugin/SDK sources
 *       * Codex: `getCodexMirroredSkillRoots()` (derived from `home-isolation.ts` `SHARED_DIRECTORIES`)
 *   - CLI Tools:
 *       * Runtime availability from `HARNESS_CAPABILITIES` (`cli_tools`) + `CODEX_BUILTIN_MCP_SERVERS`
 *       * Per-tool exclusion from `getExcludedCliToolsForAgent()` (shared by `cli-tools-mcp.ts` and `builtin-tools/cli-tools.ts`)
 *
 * Active Turn Mounts ("本轮挂载"):
 *   Recorded directly inside each runtime's real turn assembly path
 *   (`agent-loop.ts`, `claude-client.ts`, `codex/runtime.ts`) and read back by
 *   `/api/plugins/turn-mounts?sessionId=...`. Returns `null` when no turn has
 *   executed in the session yet (never re-computed from current config on an
 *   empty chat, never defaults an unbound session to CodePilot, never uses a
 *   fixed per-tool token formula when a runtime does not expose schemas).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RUNTIME_IDS, type RuntimeId } from '@/lib/runtime/runtime-id';
import {
  getRuntimeNoProjectionReason,
  runtimeProjectsCodePilotCapabilities,
} from '@/lib/runtime/runtime-catalog';
import {
  HARNESS_CAPABILITIES,
  getCapability,
  getCapabilityExposure,
} from '@/lib/harness/capability-contract';
import { BUILTIN_MCP_CATALOG, type BuiltInMcpEntry } from '@/lib/builtin-mcp-catalog';
import {
  loadAllMcpServers,
  loadDisabledMcpServerNames,
  loadProjectMcpServers,
} from '@/lib/mcp-loader';
import { getMcpConnectionMetrics } from '@/lib/mcp-connection-manager';
import {
  CODEX_BUILTIN_MCP_SERVERS,
  CODEX_INJECTS_USER_CLAUDE_MCP,
} from '@/lib/codex/builtin-mcp-servers';
import { getCodexMirroredSkillRoots } from '@/lib/codex/home-isolation';
import {
  discoverSkills,
  getClaudeSdkSkillRoots,
} from '@/lib/skill-discovery';
import { getExcludedCliToolsForAgent } from '@/lib/extension-state';
import { getSetting, setSetting } from '@/lib/db';

export type InjectionState = 'injected' | 'not_injected' | 'unknown';

export interface RuntimeInjectionCell {
  runtime: RuntimeId;
  state: InjectionState;
  reasonZh: string;
  reasonEn: string;
  /** True when the runtime cannot honor CodePilot's enable/disable switch. */
  switchUnsupported?: boolean;
}

export type RuntimeInjectionMatrix = Record<RuntimeId, RuntimeInjectionCell>;

const CHARS_PER_TOKEN = 4;

export function estimateSkillDescriptionTokens(name: string, description: string): number {
  const bytes = (name?.length ?? 0) + (description?.length ?? 0) + 16;
  return Math.max(1, Math.ceil(bytes / CHARS_PER_TOKEN));
}

function isPathInsideRoot(filePath: string | undefined, rootDir: string): boolean {
  if (!filePath) return false;
  const resolvedFile = path.resolve(filePath);
  const resolvedRoot = path.resolve(rootDir);
  return resolvedFile === resolvedRoot || resolvedFile.startsWith(resolvedRoot + path.sep);
}

// ── External MCP Server Matrix ───────────────────────────────────────────

/**
 * Derive per-runtime injection status for a user-configured MCP server strictly
 * from the real runtime loaders (`loadAllMcpServers`, `loadProjectMcpServers`,
 * `loadDisabledMcpServerNames`, `CODEX_INJECTS_USER_CLAUDE_MCP`).
 */
export function deriveUserMcpMatrix(input: {
  name: string;
  enabled: boolean;
  source?: string;
  projectCwd?: string;
  /** Optional pre-loaded Native loader snapshot (`loadAllMcpServers()` ONLY — does not load project `.mcp.json`). */
  nativeActiveServerNames?: ReadonlySet<string>;
  /** Optional pre-loaded Claude Code loader snapshot (`loadAllMcpServers()` + `loadProjectMcpServers(cwd)`). */
  claudeActiveServerNames?: ReadonlySet<string>;
  /** Shorthand test/caller snapshot applied to both loaders when separate sets are not provided. */
  activeServerNames?: ReadonlySet<string>;
  disabledServerNames?: ReadonlySet<string>;
}): RuntimeInjectionMatrix {
  const nativeActiveNames = input.nativeActiveServerNames
    ?? input.activeServerNames
    ?? new Set(Object.keys(loadAllMcpServers() ?? {}));
  const claudeActiveNames = input.claudeActiveServerNames
    ?? input.activeServerNames
    ?? (() => {
      const globalActive = loadAllMcpServers() ?? {};
      const projectActive = input.projectCwd ? (loadProjectMcpServers(input.projectCwd) ?? {}) : {};
      return new Set([...Object.keys(globalActive), ...Object.keys(projectActive)]);
    })();
  const disabledNames = input.disabledServerNames
    ?? new Set(loadDisabledMcpServerNames(input.projectCwd));

  const isDisabled = !input.enabled || disabledNames.has(input.name);
  // Strictly check each runtime's ACTUAL loader result:
  // - CodePilot Native (`api/chat/route.ts`) calls `loadAllMcpServers()` only (global config, NOT project `.mcp.json`).
  // - Claude Code loads both global config and project `.mcp.json` (minus `deniedMcpServers`).
  // - Codex does not load user Claude MCPs (`CODEX_INJECTS_USER_CLAUDE_MCP`).
  const loadedByNative = !isDisabled && nativeActiveNames.has(input.name);
  const loadedByClaude = !isDisabled && claudeActiveNames.has(input.name);
  const loadedByCodex = !isDisabled && CODEX_INJECTS_USER_CLAUDE_MCP && nativeActiveNames.has(input.name);

  const noProjectionCell = (runtime: RuntimeId): RuntimeInjectionCell => {
    const reason = getRuntimeNoProjectionReason(runtime);
    return {
      runtime,
      state: 'not_injected',
      reasonZh: reason?.zh ?? '此运行时不注入 CodePilot 扩展',
      reasonEn: reason?.en ?? 'This runtime does not project CodePilot extensions',
    };
  };

  return {
    claude_code: loadedByClaude
      ? {
          runtime: 'claude_code',
          state: 'injected',
          reasonZh: input.source === 'project'
            ? 'Claude Code 通过项目 .mcp.json 注入'
            : 'Claude Code 通过 ~/.claude 配置注入',
          reasonEn: input.source === 'project'
            ? 'Injected into Claude Code from project .mcp.json'
            : 'Injected into Claude Code from ~/.claude config',
        }
      : {
          runtime: 'claude_code',
          state: 'not_injected',
          reasonZh: isDisabled
            ? '已在 CodePilot 中停用（通过 deniedMcpServers 排除）'
            : '未出现在 Claude Code 可加载 MCP 列表中',
          reasonEn: isDisabled
            ? 'Disabled in CodePilot (excluded via deniedMcpServers)'
            : 'Not present in loaded Claude Code MCP servers',
        },
    codepilot_runtime: loadedByNative
      ? {
          runtime: 'codepilot_runtime',
          state: 'injected',
          reasonZh: 'CodePilot 运行时通过原生 MCP 连接池加载',
          reasonEn: 'Loaded by CodePilot Runtime native MCP pool',
        }
      : {
          runtime: 'codepilot_runtime',
          state: 'not_injected',
          reasonZh: isDisabled
            ? '已在 CodePilot 中停用'
            : input.source === 'project'
              ? 'CodePilot 运行时目前仅加载全局 MCP 配置，不加载项目 .mcp.json'
              : '未出现在 loadAllMcpServers() 加载结果中',
          reasonEn: isDisabled
            ? 'Disabled in CodePilot'
            : input.source === 'project'
              ? 'CodePilot Runtime loads global MCP config only; project .mcp.json is not loaded'
              : 'Not present in loadAllMcpServers() result',
        },
    codex_runtime: loadedByCodex
      ? {
          runtime: 'codex_runtime',
          state: 'injected',
          reasonZh: 'Codex 运行时通过 MCP 配置注入',
          reasonEn: 'Injected into Codex Runtime via MCP config',
        }
        : {
          runtime: 'codex_runtime',
          state: 'not_injected',
          reasonZh: 'Codex 不读取 Claude 的 MCP 配置',
          reasonEn: 'Codex does not read Claude MCP config files',
        },
    antigravity_runtime: noProjectionCell('antigravity_runtime'),
  };
}

// ── Built-in MCP Capability Matrix ───────────────────────────────────────

/**
 * Derive per-runtime injection status for a built-in MCP capability strictly
 * from `HARNESS_CAPABILITIES` (`capability-contract.ts`) +
 * `CODEX_BUILTIN_MCP_SERVERS` (`builtin-mcp-servers.ts`).
 */
export function deriveBuiltinMcpMatrix(entry: BuiltInMcpEntry): RuntimeInjectionMatrix {
  const triggerZh =
    entry.triggerCondition === 'always'
      ? '每轮对话自动注入'
      : entry.triggerCondition === 'workspace'
        ? '在已绑定助理工作区时注入'
        : '对话命中相关关键词时按需注入';
  const triggerEn =
    entry.triggerCondition === 'always'
      ? 'Injected on every turn'
      : entry.triggerCondition === 'workspace'
        ? 'Injected in bound assistant workspace'
        : 'Injected on demand when keywords match';

  const toolSet = new Set(entry.toolNames);
  const matchedCaps = HARNESS_CAPABILITIES.filter((cap) =>
    cap.toolNames.some((toolName) => toolSet.has(toolName)),
  );

  const isSupportedInContract = (runtimeId: RuntimeId): boolean =>
    matchedCaps.some((cap) => getCapabilityExposure(cap, runtimeId).kind !== 'unsupported');

  const claudeSupported = isSupportedInContract('claude_code');
  const nativeSupported = isSupportedInContract('codepilot_runtime');
  const codexHttpMcpSupported = Object.values(CODEX_BUILTIN_MCP_SERVERS).some(
    (server) => server.catalogName === entry.name,
  );
  const codexProxyOnly = !codexHttpMcpSupported && isSupportedInContract('codex_runtime');
  const agyReason = getRuntimeNoProjectionReason('antigravity_runtime');

  return {
    claude_code: claudeSupported
      ? {
          runtime: 'claude_code',
          state: 'injected',
          reasonZh: `Claude Code 内置 MCP：${triggerZh}`,
          reasonEn: `Claude Code built-in MCP: ${triggerEn}`,
        }
      : {
          runtime: 'claude_code',
          state: 'not_injected',
          reasonZh: 'Claude Code 运行时未接入此内置能力',
          reasonEn: 'Not wired into Claude Code Runtime',
        },
    codepilot_runtime: nativeSupported
      ? {
          runtime: 'codepilot_runtime',
          state: 'injected',
          reasonZh: `CodePilot 原生内置工具：${triggerZh}`,
          reasonEn: `CodePilot native built-in tools: ${triggerEn}`,
        }
      : {
          runtime: 'codepilot_runtime',
          state: 'not_injected',
          reasonZh: 'CodePilot 运行时未接入此内置能力',
          reasonEn: 'Not wired into CodePilot Runtime',
        },
    codex_runtime: codexHttpMcpSupported
      ? {
          runtime: 'codex_runtime',
          state: 'injected',
          reasonZh: `Codex 通过内置 HTTP MCP 桥接：${triggerZh}`,
          reasonEn: `Codex built-in HTTP MCP bridge: ${triggerEn}`,
        }
      : codexProxyOnly
        ? {
            runtime: 'codex_runtime',
            state: 'unknown',
            reasonZh: '仅 Codex API 代理路径可用，Codex 账号内置 MCP 未接入',
            reasonEn: 'Available only on Codex API proxy path; not wired into Codex Account built-in MCP',
          }
        : {
            runtime: 'codex_runtime',
            state: 'not_injected',
            reasonZh: 'Codex 运行时未接入此内置能力',
            reasonEn: 'Not wired into Codex Runtime',
          },
    antigravity_runtime: {
      runtime: 'antigravity_runtime',
      state: 'not_injected',
      reasonZh: agyReason?.zh ?? 'Antigravity 运行时不注入 CodePilot 内置能力',
      reasonEn: agyReason?.en ?? 'Antigravity Runtime does not project CodePilot built-in capabilities',
    },
  };
}

// ── Skill Injection Matrix ───────────────────────────────────────────────

export function deriveSkillMatrix(input: {
  name: string;
  source: 'global' | 'project' | 'plugin' | 'installed' | 'sdk';
  installedSource?: 'agents' | 'claude';
  filePath?: string;
  workingDirectory?: string;
  enabled: boolean;
  /** Optional pre-loaded `discoverSkills()` snapshots to avoid re-scanning disk per row. */
  nativeDiscoveredNames?: ReadonlySet<string>;
  nativeAllDiscoveredNames?: ReadonlySet<string>;
}): RuntimeInjectionMatrix {
  const disabled = !input.enabled;
  const key = input.name.toLowerCase();

  // 1. CodePilot Runtime — derived directly from `discoverSkills(cwd)`
  const discoveredNames = input.nativeDiscoveredNames
    ?? new Set(discoverSkills(input.workingDirectory).map((s) => s.name.toLowerCase()));
  const allDiscoveredNames = input.nativeAllDiscoveredNames
    ?? new Set(discoverSkills(input.workingDirectory, { includeDisabled: true }).map((s) => s.name.toLowerCase()));

  const nativeLoaded = discoveredNames.has(key);
  const nativeExcludedByToggle = !nativeLoaded && allDiscoveredNames.has(key);

  const codepilotCell: RuntimeInjectionCell = nativeLoaded
    ? {
        runtime: 'codepilot_runtime',
        state: 'injected',
        reasonZh: 'CodePilot 运行时通过 discoverSkills() 加载',
        reasonEn: 'Loaded by CodePilot Runtime via discoverSkills()',
      }
    : nativeExcludedByToggle
      ? {
          runtime: 'codepilot_runtime',
          state: 'not_injected',
          reasonZh: '已在 CodePilot 中停用，Skill 工具不再加载',
          reasonEn: 'Disabled in CodePilot; excluded from Skill tool',
        }
      : {
          runtime: 'codepilot_runtime',
          state: 'not_injected',
          reasonZh: 'CodePilot 运行时的 discoverSkills() 未扫描此来源',
          reasonEn: 'Not scanned by CodePilot Runtime discoverSkills()',
        };

  // 2. Claude Code — derived from `getClaudeSdkSkillRoots(cwd)` (settingSources) + plugin/sdk sources
  const claudeRoots = getClaudeSdkSkillRoots(input.workingDirectory);
  const agentsRoot = path.join(os.homedir(), '.agents', 'skills');
  const inAgentsRoot = isPathInsideRoot(input.filePath, agentsRoot)
    || (input.source === 'installed' && input.installedSource === 'agents');
  const inClaudeRoots = input.filePath
    ? claudeRoots.some((root) => isPathInsideRoot(input.filePath, root))
    : (input.source === 'global' || input.source === 'project' || (input.source === 'installed' && input.installedSource === 'claude'));
  const claudeLoadsThisSkill = !inAgentsRoot && (inClaudeRoots || input.source === 'plugin' || input.source === 'sdk');

  const claudeCell: RuntimeInjectionCell = !claudeLoadsThisSkill
    ? {
        runtime: 'claude_code',
        state: 'not_injected',
        reasonZh: 'Claude Code 不扫描 ~/.agents/skills 目录',
        reasonEn: 'Claude Code does not scan ~/.agents/skills',
      }
    : disabled
      ? {
          runtime: 'claude_code',
          state: 'injected',
          switchUnsupported: true,
          reasonZh: '此运行时不受开关控制（Claude Code SDK 仅按文件系统加载）',
          reasonEn: 'Not controlled by switch in this runtime (Claude Code SDK loads from filesystem)',
        }
      : {
          runtime: 'claude_code',
          state: 'injected',
          reasonZh: 'Claude Code 通过 settingSources 从本地目录加载',
          reasonEn: 'Loaded by Claude Code via settingSources',
        };

  // 3. Codex — derived directly from `getCodexMirroredSkillRoots()` (`home-isolation.ts`)
  const codexRoots = getCodexMirroredSkillRoots();
  const inCodexMirroredRoots = input.filePath
    ? codexRoots.some((root) => isPathInsideRoot(input.filePath, root))
    : false;

  const codexCell: RuntimeInjectionCell = inCodexMirroredRoots
    ? {
        runtime: 'codex_runtime',
        state: 'injected',
        switchUnsupported: disabled || undefined,
        reasonZh: disabled
          ? '此运行时不受开关控制（来自 Codex 镜像的 ~/.codex/skills）'
          : 'Codex 通过隔离目录镜像 ~/.codex/skills 加载',
        reasonEn: disabled
          ? 'Not controlled by switch (loaded from mirrored ~/.codex/skills)'
          : 'Loaded by Codex via mirrored ~/.codex/skills',
      }
    : inAgentsRoot
      ? {
          runtime: 'codex_runtime',
          state: 'unknown',
          switchUnsupported: disabled || undefined,
          reasonZh: disabled
            ? '此运行时不受开关控制（Codex 按自身目录加载）'
            : '取决于 Codex 是否加载 ~/.agents/skills（此运行时不受开关控制）',
          reasonEn: disabled
            ? 'Not controlled by switch in this runtime (Codex loads from its own home)'
            : 'Depends on Codex ~/.agents/skills discovery (not controlled by switch)',
        }
      : {
          runtime: 'codex_runtime',
          state: 'not_injected',
          reasonZh: 'Codex 仅镜像 ~/.codex/skills，不读取此目录',
          reasonEn: 'Codex only mirrors ~/.codex/skills and does not read this directory',
        };

  const agyReason = getRuntimeNoProjectionReason('antigravity_runtime');
  return {
    claude_code: claudeCell,
    codepilot_runtime: codepilotCell,
    codex_runtime: codexCell,
    antigravity_runtime: {
      runtime: 'antigravity_runtime',
      state: 'not_injected',
      reasonZh: agyReason?.zh ?? 'Antigravity 运行时不注入 CodePilot 扩展；你在 agy 中配置的 skills 由 agy 自行加载',
      reasonEn: agyReason?.en ?? 'Antigravity Runtime does not inject CodePilot skills; skills configured in agy load natively',
    },
  };
}

// ── CLI Tool Injection Matrix ────────────────────────────────────────────

export function deriveCliToolMatrix(input: {
  id: string;
  enabled: boolean;
}): RuntimeInjectionMatrix {
  const excluded = getExcludedCliToolsForAgent();
  const effectiveEnabled = input.enabled && !excluded.has(input.id.trim().toLowerCase());
  const cliCap = getCapability('cli_tools');
  const codexHasCliMcp = Object.values(CODEX_BUILTIN_MCP_SERVERS).some(
    (s) => s.catalogName === 'codepilot-cli-tools',
  );

  const makeCell = (runtime: RuntimeId): RuntimeInjectionCell => {
    if (!runtimeProjectsCodePilotCapabilities(runtime)) {
      const reason = getRuntimeNoProjectionReason(runtime);
      return {
        runtime,
        state: 'not_injected',
        reasonZh: reason?.zh ?? '此运行时不注入 CodePilot 内置能力',
        reasonEn: reason?.en ?? 'This runtime does not project CodePilot built-in capabilities',
      };
    }
    const runtimeWired = runtime === 'codex_runtime'
      ? codexHasCliMcp
      : Boolean(cliCap && getCapabilityExposure(cliCap, runtime).kind !== 'unsupported');

    if (!runtimeWired) {
      return {
        runtime,
        state: 'not_injected',
        reasonZh: '该运行时未接入内置 CLI 工具目录',
        reasonEn: 'Built-in CLI tools catalog is not wired into this runtime',
      };
    }

    return effectiveEnabled
      ? {
          runtime,
          state: 'injected',
          reasonZh: '通过内置 CLI 工具目录向 Agent 介绍',
          reasonEn: 'Exposed to Agent via built-in CLI tools catalog',
        }
      : {
          runtime,
          state: 'not_injected',
          reasonZh: '已停用，不再向 Agent 介绍（本机程序仍在）',
          reasonEn: 'Disabled from Agent catalog (binary stays installed)',
        };
  };

  return {
    claude_code: makeCell('claude_code'),
    codepilot_runtime: makeCell('codepilot_runtime'),
    codex_runtime: makeCell('codex_runtime'),
    antigravity_runtime: makeCell('antigravity_runtime'),
  };
}

// ── Recorded Active Turn Mounts (Actual Turn Assembly Results) ───────────

export interface TurnMountedMcpItem {
  name: string;
  kind: 'builtin' | 'external';
  toolCount: number | null;
  /**
   * Real serialized tool-schema estimate (CodePilot Native) or `null` when the
   * runtime does not expose raw schemas (Claude Code / Codex). Never a fixed
   * per-tool placeholder formula.
   */
  estimatedTokens: number | null;
  lastConnectMs?: number;
}

export interface TurnMountedSkillItem {
  name: string;
  /** Estimated from real skill name + description text, or `null` if description unavailable. */
  estimatedTokens: number | null;
}

export interface TurnMountedExtensionsSnapshot {
  runtimeId: RuntimeId;
  recordedAt: number;
  mcps: TurnMountedMcpItem[];
  skills: TurnMountedSkillItem[];
  /** Sum of known `estimatedTokens`, or `null` when no mounted item has a real estimate. */
  totalEstimatedTokens: number | null;
  /** True when at least one mounted item lacks a real token estimate. */
  hasUnestimatedItems: boolean;
}

const MAX_RECORDED_SESSIONS = 200;
const MAX_PERSISTED_SESSIONS = 50;
const GLOBAL_TURN_MOUNTS_KEY = '__codepilot_turn_mounts_v1__';
const DB_TURN_MOUNTS_SETTING_KEY = 'turn_mounts_recent_v1';

function getTurnMountsStore(): Map<string, TurnMountedExtensionsSnapshot> {
  const g = globalThis as Record<string, unknown>;
  if (!(g[GLOBAL_TURN_MOUNTS_KEY] instanceof Map)) {
    g[GLOBAL_TURN_MOUNTS_KEY] = new Map<string, TurnMountedExtensionsSnapshot>();
  }
  return g[GLOBAL_TURN_MOUNTS_KEY] as Map<string, TurnMountedExtensionsSnapshot>;
}

function readPersistedTurnMounts(): Record<string, TurnMountedExtensionsSnapshot> {
  try {
    const raw = getSetting(DB_TURN_MOUNTS_SETTING_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, TurnMountedExtensionsSnapshot>;
  } catch {
    return {};
  }
}

function writePersistedTurnMounts(map: Record<string, TurnMountedExtensionsSnapshot>): void {
  try {
    // Keep only the most recent MAX_PERSISTED_SESSIONS entries by recordedAt
    const entries = Object.entries(map)
      .sort((a, b) => (b[1]?.recordedAt ?? 0) - (a[1]?.recordedAt ?? 0))
      .slice(0, MAX_PERSISTED_SESSIONS);
    setSetting(DB_TURN_MOUNTS_SETTING_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Best-effort persistence — never block execution
  }
}

function finalizeTurnSnapshot(
  runtimeId: RuntimeId,
  mcps: TurnMountedMcpItem[],
  skills: TurnMountedSkillItem[],
): TurnMountedExtensionsSnapshot {
  const sortedMcps = [...mcps].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'external' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const sortedSkills = [...skills].sort((a, b) => a.name.localeCompare(b.name));

  let sum = 0;
  let hasAnyEstimate = false;
  let hasUnestimatedItems = false;

  for (const m of sortedMcps) {
    if (typeof m.estimatedTokens === 'number') {
      sum += m.estimatedTokens;
      hasAnyEstimate = true;
    } else {
      hasUnestimatedItems = true;
    }
  }
  for (const s of sortedSkills) {
    if (typeof s.estimatedTokens === 'number') {
      sum += s.estimatedTokens;
      hasAnyEstimate = true;
    } else {
      hasUnestimatedItems = true;
    }
  }

  return {
    runtimeId,
    recordedAt: Date.now(),
    mcps: sortedMcps,
    skills: sortedSkills,
    totalEstimatedTokens: hasAnyEstimate ? sum : null,
    hasUnestimatedItems,
  };
}

export function recordTurnMountedExtensions(
  sessionId: string,
  snapshot: TurnMountedExtensionsSnapshot,
): void {
  if (!sessionId) return;
  const store = getTurnMountsStore();
  if (store.has(sessionId)) {
    store.delete(sessionId);
  }
  store.set(sessionId, snapshot);
  while (store.size > MAX_RECORDED_SESSIONS) {
    const oldest = store.keys().next().value;
    if (oldest !== undefined) store.delete(oldest);
    else break;
  }
  // Persist to SQLite settings so recently executed sessions keep their real
  // turn mounts across app restarts (zero schema migration required).
  const persisted = readPersistedTurnMounts();
  persisted[sessionId] = snapshot;
  writePersistedTurnMounts(persisted);
}

export function getRecordedTurnMountedExtensions(
  sessionId: string | undefined | null,
): TurnMountedExtensionsSnapshot | null {
  if (!sessionId) return null;
  const store = getTurnMountsStore();
  const cached = store.get(sessionId);
  if (cached) return cached;
  // Cold cache after app restart — hydrate from SQLite settings if recorded.
  const persisted = readPersistedTurnMounts();
  const saved = persisted[sessionId] ?? null;
  if (saved) {
    store.set(sessionId, saved);
  }
  return saved;
}

export function clearRecordedTurnMountedExtensions(
  sessionId?: string,
  options?: { memoryOnly?: boolean },
): void {
  const store = getTurnMountsStore();
  if (sessionId) {
    store.delete(sessionId);
  } else {
    store.clear();
  }
  if (!options?.memoryOnly) {
    if (sessionId) {
      const persisted = readPersistedTurnMounts();
      if (sessionId in persisted) {
        delete persisted[sessionId];
        writePersistedTurnMounts(persisted);
      }
    } else {
      writePersistedTurnMounts({});
    }
  }
}

/**
 * Record the ACTUAL extensions assembled for a `codepilot_runtime` turn
 * (called directly from `agent-loop.ts` right after `syncMcpConnections` + `assembleTools`).
 */
export function recordNativeTurnMounts(
  sessionId: string,
  input: {
    workingDirectory?: string;
    externalMcpNames: readonly string[];
    builtinToolNames?: readonly string[];
  },
): TurnMountedExtensionsSnapshot {
  const nativeMetrics = getMcpConnectionMetrics();
  const mcps: TurnMountedMcpItem[] = [];

  for (const name of Array.from(new Set(input.externalMcpNames))) {
    const m = nativeMetrics[name];
    mcps.push({
      name,
      kind: 'external',
      toolCount: m && m.status === 'connected' ? m.tools : null,
      estimatedTokens: typeof m?.estimatedTokens === 'number' ? m.estimatedTokens : null,
      ...(typeof m?.lastConnectMs === 'number' ? { lastConnectMs: m.lastConnectMs } : {}),
    });
  }

  if (input.builtinToolNames && input.builtinToolNames.length > 0) {
    const activeToolSet = new Set(input.builtinToolNames);
    for (const entry of BUILTIN_MCP_CATALOG) {
      const mountedCount = entry.toolNames.filter((tn) => activeToolSet.has(tn)).length;
      if (mountedCount > 0) {
        mcps.push({
          name: entry.name,
          kind: 'builtin',
          toolCount: mountedCount,
          estimatedTokens: null,
        });
      }
    }
  }

  const loadedSkills = discoverSkills(input.workingDirectory);
  const skills: TurnMountedSkillItem[] = loadedSkills.map((sk) => ({
    name: sk.name,
    estimatedTokens: estimateSkillDescriptionTokens(sk.name, sk.description),
  }));

  const snapshot = finalizeTurnSnapshot('codepilot_runtime', mcps, skills);
  recordTurnMountedExtensions(sessionId, snapshot);
  return snapshot;
}

/**
 * Record the ACTUAL extensions reported by Claude Agent SDK for a `claude_code`
 * turn (called directly from `claude-client.ts` on `system/init`).
 * Does NOT invent fixed per-tool token estimates for MCP servers.
 */
export function recordClaudeTurnMounts(
  sessionId: string,
  input: {
    workingDirectory?: string;
    sdkMcpServers?: ReadonlyArray<{ name: string; status?: string; tools?: ReadonlyArray<{ name: string }> }>;
    builtinMcpNames?: readonly string[];
    sdkSkills?: readonly string[];
  },
): TurnMountedExtensionsSnapshot {
  const builtinSet = new Set(input.builtinMcpNames ?? []);
  const catalogByName = new Map(BUILTIN_MCP_CATALOG.map((e) => [e.name, e]));
  const mcps: TurnMountedMcpItem[] = [];
  const seenMcp = new Set<string>();

  for (const srv of input.sdkMcpServers ?? []) {
    if (!srv?.name) continue;
    // Skip disconnected / failed / disabled servers
    if (srv.status && srv.status !== 'connected') continue;
    seenMcp.add(srv.name);
    const isBuiltin = builtinSet.has(srv.name) || catalogByName.has(srv.name);
    const catalogEntry = catalogByName.get(srv.name);
    const toolCount = Array.isArray(srv.tools) && srv.tools.length > 0
      ? srv.tools.length
      : (catalogEntry ? catalogEntry.toolNames.length : null);
    mcps.push({
      name: srv.name,
      kind: isBuiltin ? 'builtin' : 'external',
      toolCount,
      // Claude Code SDK does not expose raw MCP tool JSON schemas — never fabricate an estimate.
      estimatedTokens: null,
    });
  }

  for (const name of builtinSet) {
    if (seenMcp.has(name)) continue;
    const catalogEntry = catalogByName.get(name);
    mcps.push({
      name,
      kind: 'builtin',
      toolCount: catalogEntry ? catalogEntry.toolNames.length : null,
      estimatedTokens: null,
    });
  }

  const localSkills = discoverSkills(input.workingDirectory, { includeDisabled: true });
  const localByName = new Map(localSkills.map((s) => [s.name.toLowerCase(), s]));
  const seenSkills = new Set<string>();
  const skills: TurnMountedSkillItem[] = [];

  for (const rawName of input.sdkSkills ?? []) {
    const clean = String(rawName || '').trim().replace(/^\//, '');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenSkills.has(key)) continue;
    seenSkills.add(key);
    const matched = localByName.get(key);
    skills.push({
      name: matched?.name ?? clean,
      estimatedTokens: matched
        ? estimateSkillDescriptionTokens(matched.name, matched.description)
        : null,
    });
  }

  const snapshot = finalizeTurnSnapshot('claude_code', mcps, skills);
  recordTurnMountedExtensions(sessionId, snapshot);
  return snapshot;
}

/**
 * Record the ACTUAL built-in MCP servers and mirrored Codex skills mounted for
 * a `codex_runtime` turn (called directly from `codex/runtime.ts` right after
 * `codexMcpServers` is assembled).
 */
export function recordCodexTurnMounts(
  sessionId: string,
  input: {
    codexMcpServerNames: readonly string[];
  },
): TurnMountedExtensionsSnapshot {
  const mcps: TurnMountedMcpItem[] = [];
  const catalogByName = new Map(BUILTIN_MCP_CATALOG.map((e) => [e.name, e]));

  for (const serverName of Array.from(new Set(input.codexMcpServerNames))) {
    const registered = CODEX_BUILTIN_MCP_SERVERS[serverName];
    const catalogEntry = registered ? catalogByName.get(registered.catalogName) : undefined;
    mcps.push({
      name: serverName,
      kind: registered ? 'builtin' : 'external',
      toolCount: catalogEntry ? catalogEntry.toolNames.length : null,
      // Codex app-server does not expose raw MCP tool JSON schemas.
      estimatedTokens: null,
    });
  }

  // Scan mirrored Codex skill roots (`~/.codex/skills`) directly
  const skills: TurnMountedSkillItem[] = [];
  const seen = new Set<string>();
  for (const root of getCodexMirroredSkillRoots()) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const skillFile = path.join(root, entry.name, 'SKILL.md');
          if (fs.existsSync(skillFile)) {
            const key = entry.name.toLowerCase();
            if (!seen.has(key)) {
              seen.add(key);
              let est: number | null = null;
              try {
                const content = fs.readFileSync(skillFile, 'utf-8');
                const descMatch = content.match(/^description:\s*(.+)$/m);
                if (descMatch) {
                  est = estimateSkillDescriptionTokens(entry.name, descMatch[1].trim());
                }
              } catch { /* unreadable */ }
              skills.push({ name: entry.name, estimatedTokens: est });
            }
          }
        }
      }
    } catch { /* skip inaccessible */ }
  }

  const snapshot = finalizeTurnSnapshot('codex_runtime', mcps, skills);
  recordTurnMountedExtensions(sessionId, snapshot);
  return snapshot;
}

// Keep RUNTIME_IDS referenced for compile-time verification of matrix keys
void RUNTIME_IDS;
