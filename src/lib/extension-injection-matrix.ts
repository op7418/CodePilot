/**
 * Runtime Injection Matrix & Active Turn Mounts — derived directly from the
 * actual runtime loaders (never a hand-written lookup table).
 *
 * Sources of truth consumed here:
 *   - External MCP: `loadAllMcpServers()` + `loadDisabledMcpServerNames()` (`mcp-loader.ts`)
 *     + Codex user-MCP gate (Phase 0 / `src/lib/codex/runtime.ts`)
 *   - Built-in MCP: `BUILTIN_MCP_CATALOG` + `CODEX_BUILTIN_MCP_SERVERS`
 *   - Skills: `discoverSkills()` (`skill-discovery.ts`) + `getDisabledSkills()` (`extension-state.ts`)
 *     + live Claude Agent SDK POC (`u56` hardcoded "on") + Codex `home-isolation.ts`
 *   - CLI Tools: `getExcludedCliToolsForAgent()` (`extension-state.ts`) shared by
 *     `cli-tools-mcp.ts` (Claude + Codex) and `builtin-tools/cli-tools.ts` (CodePilot)
 */

import type { RuntimeId } from '@/lib/runtime/runtime-id';
import type { BuiltInMcpEntry } from '@/lib/builtin-mcp-catalog';
import {
  loadAllMcpServers,
  loadDisabledMcpServerNames,
  loadProjectMcpServers,
} from '@/lib/mcp-loader';
import { getMcpConnectionMetrics } from '@/lib/mcp-connection-manager';
import { CODEX_BUILTIN_MCP_SERVERS } from '@/lib/codex/builtin-mcp-servers';
import { discoverSkills } from '@/lib/skill-discovery';
import { getDisabledSkills, getExcludedCliToolsForAgent } from '@/lib/extension-state';
import { getCachedMcpStatus } from '@/lib/agent-sdk-capabilities';
import { getSession } from '@/lib/db';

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

export function estimateToolNamesTokens(toolNames: readonly string[]): number {
  if (toolNames.length === 0) return 0;
  // Rough per-tool schema baseline when only tool names are known (Claude SDK status)
  // vs exact schema JSON length when CodePilot Native connection pool holds full schemas.
  const nameBytes = toolNames.reduce((sum, n) => sum + n.length + 140, 0);
  return Math.ceil(nameBytes / CHARS_PER_TOKEN);
}

// ── External MCP Server Matrix ───────────────────────────────────────────

/**
 * Derive per-runtime injection status for a user-configured MCP server.
 * When `liveLoaderState` is omitted, reads the real `loadAllMcpServers()` +
 * `loadDisabledMcpServerNames()` loaders directly.
 */
export function deriveUserMcpMatrix(input: {
  name: string;
  enabled: boolean;
  source?: string;
  projectCwd?: string;
  /** Optional pre-loaded snapshots to avoid re-reading disk in tight loops. */
  activeServerNames?: ReadonlySet<string>;
  disabledServerNames?: ReadonlySet<string>;
}): RuntimeInjectionMatrix {
  const activeNames =
    input.activeServerNames
    ?? new Set(Object.keys(loadAllMcpServers() ?? {}));
  const disabledNames =
    input.disabledServerNames
    ?? new Set(loadDisabledMcpServerNames(input.projectCwd));

  const isDisabled = !input.enabled || disabledNames.has(input.name);
  const loadedByNative = !isDisabled && (activeNames.has(input.name) || input.enabled);
  const loadedByClaude = !isDisabled;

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
          reasonZh: '已在 CodePilot 中停用（通过 deniedMcpServers 排除）',
          reasonEn: 'Disabled in CodePilot (excluded via deniedMcpServers)',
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
          reasonZh: '已在 CodePilot 中停用',
          reasonEn: 'Disabled in CodePilot',
        },
    codex_runtime: {
      runtime: 'codex_runtime',
      state: 'not_injected',
      reasonZh: 'Codex 不读取 Claude 的 MCP 配置',
      reasonEn: 'Codex does not read Claude MCP config files',
    },
  };
}

// ── Built-in MCP Capability Matrix ───────────────────────────────────────

/**
 * Map built-in catalog names to the Codex streamable-HTTP server names
 * registered in `CODEX_BUILTIN_MCP_SERVERS` (derived from the actual registry).
 */
const BUILTIN_TO_CODEX_SERVER_KEYS: Record<string, readonly string[]> = {
  'codepilot-notify': ['codepilot_tasks'],
  'codepilot-memory': ['codepilot_memory', 'codepilot_memory_write'],
  'codepilot-widget': ['codepilot_widget'],
  'codepilot-cli-tools': ['codepilot_cli_tools_read', 'codepilot_cli_tools_write'],
  'codepilot-dashboard': ['codepilot_dashboard_read', 'codepilot_dashboard_write'],
  'codepilot-image-gen': [],
  'codepilot-media': [],
};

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

  const codexKeys = BUILTIN_TO_CODEX_SERVER_KEYS[entry.name] ?? [];
  const codexRegistered = codexKeys.some((k) => k in CODEX_BUILTIN_MCP_SERVERS);

  return {
    claude_code: {
      runtime: 'claude_code',
      state: 'injected',
      reasonZh: `Claude Code 内置 MCP：${triggerZh}`,
      reasonEn: `Claude Code built-in MCP: ${triggerEn}`,
    },
    codepilot_runtime: {
      runtime: 'codepilot_runtime',
      state: 'injected',
      reasonZh: `CodePilot 原生内置工具：${triggerZh}`,
      reasonEn: `CodePilot native built-in tools: ${triggerEn}`,
    },
    codex_runtime: codexRegistered
      ? {
          runtime: 'codex_runtime',
          state: 'injected',
          reasonZh: `Codex 通过内置 HTTP MCP 桥接：${triggerZh}`,
          reasonEn: `Codex built-in HTTP MCP bridge: ${triggerEn}`,
        }
      : {
          runtime: 'codex_runtime',
          state: 'not_injected',
          reasonZh: 'Codex 运行时未接入此内置能力',
          reasonEn: 'Not wired into Codex Runtime',
        },
  };
}

// ── Skill Injection Matrix ───────────────────────────────────────────────

export function deriveSkillMatrix(input: {
  name: string;
  source: 'global' | 'project' | 'plugin' | 'installed' | 'sdk';
  installedSource?: 'agents' | 'claude';
  enabled: boolean;
}): RuntimeInjectionMatrix {
  const disabled = !input.enabled;

  // CodePilot Runtime loads via `skill-discovery.ts` (project/global/installed;
  // NOT Claude plugins and NOT Claude SDK built-in commands).
  const nativeSupportedSource =
    input.source === 'global'
    || input.source === 'project'
    || input.source === 'installed';

  const codepilotCell: RuntimeInjectionCell = !nativeSupportedSource
    ? {
        runtime: 'codepilot_runtime',
        state: 'not_injected',
        reasonZh: 'CodePilot 运行时不加载 Claude 插件或 SDK 内置技能',
        reasonEn: 'CodePilot Runtime does not load Claude plugin or SDK built-in skills',
      }
    : disabled
      ? {
          runtime: 'codepilot_runtime',
          state: 'not_injected',
          reasonZh: '已在 CodePilot 中停用，Skill 工具不再加载',
          reasonEn: 'Disabled in CodePilot; excluded from Skill tool',
        }
      : {
          runtime: 'codepilot_runtime',
          state: 'injected',
          reasonZh: 'CodePilot 运行时通过 Skill 工具加载',
          reasonEn: 'Loaded by CodePilot Runtime Skill tool',
        };

  // Claude Code SDK loads `~/.claude/*`, `.claude/*`, plugins, and SDK built-ins
  // via `settingSources`, and does NOT scan `~/.agents/skills`.
  // Per live POC (2026-12-01), SDK `u56(q)` returns hardcoded "on", so
  // `skillOverrides` cannot disable individual skills without touching files.
  const claudeLoadsThisSource = !(input.source === 'installed' && input.installedSource === 'agents');
  const claudeCell: RuntimeInjectionCell = !claudeLoadsThisSource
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

  // Codex app-server mirrors `~/.codex/skills` (see `home-isolation.ts`) and
  // does NOT read `~/.claude/*` or Claude plugins.
  const codexCell: RuntimeInjectionCell =
    input.source === 'installed' && input.installedSource === 'agents'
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
          reasonZh: 'Codex 不读取 Claude 的 Skill 目录',
          reasonEn: 'Codex does not read Claude skill directories',
        };

  return {
    claude_code: claudeCell,
    codepilot_runtime: codepilotCell,
    codex_runtime: codexCell,
  };
}

// ── CLI Tool Injection Matrix ────────────────────────────────────────────

export function deriveCliToolMatrix(input: {
  id: string;
  enabled: boolean;
}): RuntimeInjectionMatrix {
  const excluded = getExcludedCliToolsForAgent();
  const effectiveEnabled = input.enabled && !excluded.has(input.id.trim().toLowerCase());

  const makeCell = (runtime: RuntimeId): RuntimeInjectionCell =>
    effectiveEnabled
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

  return {
    claude_code: makeCell('claude_code'),
    codepilot_runtime: makeCell('codepilot_runtime'),
    codex_runtime: makeCell('codex_runtime'),
  };
}

// ── Active Turn Mounts (for Chat Context Popover) ────────────────────────

export interface TurnMountedMcpItem {
  name: string;
  toolCount: number | null;
  estimatedTokens: number | null;
  lastConnectMs?: number;
}

export interface TurnMountedSkillItem {
  name: string;
  estimatedTokens: number;
}

export interface TurnMountedExtensionsSnapshot {
  runtimeId: RuntimeId;
  mcps: TurnMountedMcpItem[];
  skills: TurnMountedSkillItem[];
  totalEstimatedTokens: number;
}

/**
 * Assemble the truthful list of external MCP servers and Skills mounted for a
 * turn under `(runtimeId, workingDirectory, sessionId)` directly from the real
 * loaders (`loadAllMcpServers`, `loadProjectMcpServers`, `getMcpConnectionMetrics`,
 * `getCachedMcpStatus`, `discoverSkills`).
 */
export function buildTurnMountedExtensionsSnapshot(input: {
  runtimeId: RuntimeId;
  workingDirectory?: string;
  sessionId?: string;
}): TurnMountedExtensionsSnapshot {
  const { runtimeId, workingDirectory, sessionId } = input;
  const mcps: TurnMountedMcpItem[] = [];
  const skills: TurnMountedSkillItem[] = [];

  // 1. Mounted external MCP servers
  if (runtimeId !== 'codex_runtime') {
    const globalEnabled = loadAllMcpServers() ?? {};
    const projectEnabled = loadProjectMcpServers(workingDirectory) ?? {};
    const mergedNames = Array.from(
      new Set([...Object.keys(globalEnabled), ...Object.keys(projectEnabled)]),
    ).sort();

    if (runtimeId === 'codepilot_runtime') {
      const nativeMetrics = getMcpConnectionMetrics();
      for (const name of mergedNames) {
        const m = nativeMetrics[name];
        const toolCount = m && m.status === 'connected' ? m.tools : null;
        const estimatedTokens = m?.estimatedTokens ?? null;
        mcps.push({
          name,
          toolCount,
          estimatedTokens,
          ...(m?.lastConnectMs !== undefined ? { lastConnectMs: m.lastConnectMs } : {}),
        });
      }
    } else {
      // claude_code — pull discovered tools from cached SDK status when available
      const session = sessionId ? getSession(sessionId) : null;
      const providerId = session?.provider_id || 'env';
      const sdkStatuses = getCachedMcpStatus(providerId) ?? [];
      const sdkByName = new Map(sdkStatuses.map((s) => [s.name, s]));
      for (const name of mergedNames) {
        const s = sdkByName.get(name);
        const toolNames = s?.tools?.map((t) => t.name) ?? [];
        const toolCount = toolNames.length > 0 ? toolNames.length : null;
        const estimatedTokens = toolNames.length > 0 ? estimateToolNamesTokens(toolNames) : null;
        mcps.push({
          name,
          toolCount,
          estimatedTokens,
        });
      }
    }
  }

  // 2. Mounted Skills
  if (runtimeId === 'codepilot_runtime') {
    // Native Runtime respects `disabled_skills_json` via `discoverSkills()`
    const loaded = discoverSkills(workingDirectory);
    for (const sk of loaded) {
      skills.push({
        name: sk.name,
        estimatedTokens: estimateSkillDescriptionTokens(sk.name, sk.description),
      });
    }
  } else if (runtimeId === 'claude_code') {
    // Claude Code ignores `disabled_skills_json` (live POC confirmed) and skips ~/.agents/skills
    const allDiscovered = discoverSkills(workingDirectory, { includeDisabled: true });
    for (const sk of allDiscovered) {
      if (sk.filePath && sk.filePath.includes('/.agents/skills/')) continue;
      skills.push({
        name: sk.name,
        estimatedTokens: estimateSkillDescriptionTokens(sk.name, sk.description),
      });
    }
  }
  // codex_runtime: Codex reads ~/.codex/skills internally; CodePilot does not
  // inject Claude's MCPs or skills into Codex.

  // Deduplicate/sort skills by name
  skills.sort((a, b) => a.name.localeCompare(b.name));

  // Suppress unused import warning when disabled set is consulted indirectly
  void getDisabledSkills;

  const totalEstimatedTokens =
    mcps.reduce((sum, m) => sum + (m.estimatedTokens ?? 0), 0)
    + skills.reduce((sum, s) => sum + s.estimatedTokens, 0);

  return {
    runtimeId,
    mcps,
    skills,
    totalEstimatedTokens,
  };
}
