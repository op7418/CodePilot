/**
 * Extension enable/disable/remove state & recent invocation accounting.
 *
 * Persisted in SQLite `settings` table (JSON string arrays) so we NEVER
 * move, rename, or mutate user-owned Skill files or uninstall OS CLI binaries.
 */

import { getDb, getSetting, setSetting } from '@/lib/db';
import { classifyToolUse } from '@/lib/harness/auto-invoke-accounting';

const DISABLED_SKILLS_KEY = 'disabled_skills_json';
const DISABLED_CLI_TOOLS_KEY = 'disabled_cli_tools_json';
const REMOVED_CLI_TOOLS_KEY = 'removed_cli_tools_json';

function readStringSet(settingKey: string): Set<string> {
  const raw = getSetting(settingKey);
  if (!raw) return new Set();
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim().toLowerCase()),
    );
  } catch {
    return new Set();
  }
}

function writeStringSet(settingKey: string, values: Set<string>): void {
  const sorted = Array.from(values).sort();
  setSetting(settingKey, JSON.stringify(sorted));
}

// ── Skills ───────────────────────────────────────────────────────────────

export function getDisabledSkills(): Set<string> {
  return readStringSet(DISABLED_SKILLS_KEY);
}

export function isSkillDisabled(name: string): boolean {
  return getDisabledSkills().has(name.trim().toLowerCase());
}

export function setSkillEnabled(name: string, enabled: boolean): Set<string> {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return getDisabledSkills();
  const next = getDisabledSkills();
  if (enabled) {
    next.delete(normalized);
  } else {
    next.add(normalized);
  }
  writeStringSet(DISABLED_SKILLS_KEY, next);
  return next;
}

// ── CLI Tools ────────────────────────────────────────────────────────────

export function getDisabledCliTools(): Set<string> {
  return readStringSet(DISABLED_CLI_TOOLS_KEY);
}

export function setCliToolEnabled(id: string, enabled: boolean): Set<string> {
  const normalized = id.trim().toLowerCase();
  if (!normalized) return getDisabledCliTools();
  const next = getDisabledCliTools();
  if (enabled) {
    next.delete(normalized);
  } else {
    next.add(normalized);
  }
  writeStringSet(DISABLED_CLI_TOOLS_KEY, next);
  return next;
}

export function getRemovedCliTools(): Set<string> {
  return readStringSet(REMOVED_CLI_TOOLS_KEY);
}

export function removeCliToolFromCodePilot(id: string): Set<string> {
  const normalized = id.trim().toLowerCase();
  if (!normalized) return getRemovedCliTools();
  const next = getRemovedCliTools();
  next.add(normalized);
  writeStringSet(REMOVED_CLI_TOOLS_KEY, next);
  return next;
}

export function restoreCliToolInCodePilot(id: string): Set<string> {
  const normalized = id.trim().toLowerCase();
  if (!normalized) return getRemovedCliTools();
  const next = getRemovedCliTools();
  next.delete(normalized);
  writeStringSet(REMOVED_CLI_TOOLS_KEY, next);
  return next;
}

/**
 * IDs that must be excluded from Agent CLI tool listings (both temporarily
 * disabled and permanently hidden/removed from CodePilot).
 */
export function getExcludedCliToolsForAgent(): Set<string> {
  const disabled = getDisabledCliTools();
  const removed = getRemovedCliTools();
  const merged = new Set<string>(disabled);
  for (const id of removed) merged.add(id);
  return merged;
}

// ── Recent Invocations (reuses auto-invoke-accounting) ───────────────────

export interface RecentExtensionInvocations {
  turnsSampled: number;
  mcpByServer: Record<string, number>;
  skillByName: Record<string, number>;
}

/**
 * Count actual MCP server & Skill tool invocations across the most recent N
 * assistant turns stored in SQLite, reusing `classifyToolUse` from
 * `src/lib/harness/auto-invoke-accounting.ts`.
 */
export function getRecentExtensionInvocations(limitTurns: number = 20): RecentExtensionInvocations {
  const mcpByServer: Record<string, number> = {};
  const skillByName: Record<string, number> = {};
  let turnsSampled = 0;

  try {
    const db = getDb();
    const rows = db.prepare(`
      SELECT content
      FROM messages
      WHERE role = 'assistant'
      ORDER BY created_at DESC
      LIMIT ?
    `).all(limitTurns) as Array<{ content: string }>;

    turnsSampled = rows.length;

    for (const row of rows) {
      if (!row.content || !row.content.startsWith('[')) continue;
      let blocks: unknown;
      try {
        blocks = JSON.parse(row.content);
      } catch {
        continue;
      }
      if (!Array.isArray(blocks)) continue;

      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        const b = block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown };
        if (b.type !== 'tool_use' || typeof b.name !== 'string') continue;

        const cls = classifyToolUse({
          toolUseId: typeof b.id === 'string' ? b.id : '',
          toolName: b.name,
          input: b.input,
        });
        if (!cls) continue;

        if (cls.category === 'mcp') {
          mcpByServer[cls.detail] = (mcpByServer[cls.detail] ?? 0) + 1;
        } else if (cls.category === 'skill') {
          const key = cls.detail.trim().toLowerCase();
          skillByName[key] = (skillByName[key] ?? 0) + 1;
        }
      }
    }
  } catch {
    // Best-effort read; never break extension listing on malformed rows
  }

  return { turnsSampled, mcpByServer, skillByName };
}
