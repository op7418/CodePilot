/**
 * permission-checker.ts — Permission system for the Native Runtime.
 *
 * Three-level mode system:
 * - explore: Read-only. Blocks all writes and non-allowlisted bash commands.
 * - normal: Standard mode. Auto-allows in-workspace reads and non-sensitive
 *   edits. Asks for bash commands (except strictly safe single-command
 *   read-only allowlist), out-of-workspace file/search access, and sensitive
 *   config writes.
 * - trust: Full access. Auto-allows everything except dangerous bash patterns
 *   and interactive user tools.
 *
 * Hard checks (workspace boundary, sensitive write paths, dangerous bash
 * patterns, explore deny floor) ALWAYS take precedence over session/user
 * rules so "Allow for session" can never disable them (#694).
 */

import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { resolveCanonicalPathSync } from './workspace-path-policy';

// ── Types ───────────────────────────────────────────────────────

export type PermissionMode = 'explore' | 'normal' | 'trust';
export type PermissionAction = 'allow' | 'deny' | 'ask';

export const PermissionRuleSchema = z.object({
  permission: z.string(),  // tool name or '*'
  pattern: z.string(),     // glob pattern for tool input (e.g. 'rm *', '*.env')
  action: z.enum(['allow', 'deny', 'ask']),
});

export type PermissionRule = z.infer<typeof PermissionRuleSchema>;

export interface PermissionCheckContext {
  /** Authoritative session workspace root. Never fall back to process.cwd(). */
  workingDirectory?: string;
}

export interface PermissionCheckResult {
  action: PermissionAction;
  reason?: string;
  /**
   * True when triggered by a non-overridable security boundary (workspace
   * escape, sensitive/executable write path, dangerous bash command, or
   * interactive tool). Session-level "Allow for session" approvals must not
   * be offered or honored for hard-check hits.
   */
  hardCheck?: boolean;
}

// ── Tool sets ───────────────────────────────────────────────────

export const WORKSPACE_BOUNDED_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Write',
  'Edit',
  'Grep',
  'Glob',
]);

const WRITE_TOOLS: ReadonlySet<string> = new Set(['Write', 'Edit']);

// ── Default rules per mode ──────────────────────────────────────

const EXPLORE_RULES: PermissionRule[] = [
  { permission: 'Read', pattern: '*', action: 'allow' },
  { permission: 'Glob', pattern: '*', action: 'allow' },
  { permission: 'Grep', pattern: '*', action: 'allow' },
  { permission: 'Write', pattern: '*', action: 'deny' },
  { permission: 'Edit', pattern: '*', action: 'deny' },
  { permission: 'Bash', pattern: '*', action: 'deny' },
];

const NORMAL_RULES: PermissionRule[] = [
  { permission: 'Read', pattern: '*', action: 'allow' },
  { permission: 'Glob', pattern: '*', action: 'allow' },
  { permission: 'Grep', pattern: '*', action: 'allow' },
  { permission: 'Write', pattern: '*', action: 'allow' },
  { permission: 'Edit', pattern: '*', action: 'allow' },
  { permission: 'Bash', pattern: '*', action: 'ask' },
];

const TRUST_RULES: PermissionRule[] = [
  { permission: '*', pattern: '*', action: 'allow' },
];

// Dangerous bash patterns — always ask regardless of mode or session rules
const DANGEROUS_PATTERNS = [
  /\brm\s+(-[a-zA-Z]*r|-[a-zA-Z]*f|--recursive|--force)/,
  /\brm\s+-rf\b/,
  /\bsudo\s/,
  /\bkill\s/,
  /\bkillall\s/,
  /\bchmod\s+[0-7]{3,4}\s/,
  /\bchown\s/,
  /\bmkfs\b/,
  /\bdd\s+/,
  /\bformat\b/,
  /\bfdisk\b/,
  />\s*\/dev\//,
  /\bgit\s+push\s+.*--force/,
  /\bgit\s+reset\s+--hard/,
  /\bgit\s+clean\s+-[a-zA-Z]*f/,
];

// Interactive tools that ALWAYS require user interaction regardless of mode
const ALWAYS_ASK_TOOLS = new Set(['AskUserQuestion', 'ExitPlanMode']);

// Strict character allowlist for single-command pure-args Bash auto-allow.
// Deliberately excludes every shell metacharacter across POSIX sh/bash,
// PowerShell (backtick, $, ;, |, &), and cmd.exe (^, %, &, |, >, <, quotes).
const SAFE_BASH_CHARS_RE = /^[A-Za-z0-9._/\- ]+$/;
const SAFE_SHORT_FLAG_RE = /^-[A-Za-z0-9]+$/;

// ── Path normalization & boundary helpers ───────────────────────

function normalizeCompare(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? p.toLowerCase()
    : p;
}

function isInsideCanonicalDir(canonicalTarget: string, canonicalBase: string): boolean {
  const normBase = normalizeCompare(canonicalBase);
  const normTarget = normalizeCompare(canonicalTarget);
  const prefix = normBase.endsWith(path.sep) ? normBase : normBase + path.sep;
  return normTarget === normBase || normTarget.startsWith(prefix);
}

function resolveValidWorkingDirectory(workingDirectory?: string): string | null {
  if (!workingDirectory || typeof workingDirectory !== 'string') return null;
  const trimmed = workingDirectory.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return null;
  try {
    const stat = fs.statSync(trimmed);
    if (!stat.isDirectory()) return null;
    return fs.realpathSync(trimmed);
  } catch {
    return null;
  }
}

function extractTargetPath(toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const record = input as Record<string, unknown>;
  if ((toolName === 'Read' || toolName === 'Write' || toolName === 'Edit') && typeof record.file_path === 'string') {
    return record.file_path;
  }
  if (typeof record.path === 'string') {
    return record.path;
  }
  return undefined;
}

/**
 * Strict single-command pure-argument allowlist for read-only Bash commands
 * that never execute repository-controlled config/scripts (`#694`).
 *
 * Allowed:
 * - `pwd` (no arguments)
 * - `ls` (no arguments, or safe flags + workspace-relative paths without `..`)
 *
 * Everything else (including `git status`, `npm test`, `cat`, `echo`,
 * compound commands, quotes, redirects, backticks, `^`) returns `false`.
 */
export function isStrictlySafeReadOnlyCommand(
  command: string,
  workingDirectory?: string,
): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (!SAFE_BASH_CHARS_RE.test(trimmed)) return false;

  const tokens = trimmed.split(/ +/);
  const cmd = tokens[0];
  const args = tokens.slice(1);

  if (cmd === 'pwd') {
    return args.length === 0;
  }

  if (cmd === 'ls') {
    if (args.length === 0) return true;
    const canonicalWorkspace = resolveValidWorkingDirectory(workingDirectory);
    for (const arg of args) {
      if (SAFE_SHORT_FLAG_RE.test(arg)) continue;
      if (arg.startsWith('-') || arg.startsWith('/')) return false;
      const segments = arg.split('/');
      if (segments.some(seg => seg === '..')) return false;
      if (!canonicalWorkspace) return false;
      const candidate = resolveCanonicalPathSync(path.resolve(canonicalWorkspace, arg));
      if (!isInsideCanonicalDir(candidate, canonicalWorkspace)) return false;
    }
    return true;
  }

  return false;
}

/**
 * Case-insensitive check for sensitive, executable, or prompt-injection
 * configuration paths inside a workspace (`#694`).
 *
 * Caller passes the canonical target path and canonical workspace path.
 */
export function isSensitiveWritePath(
  canonicalTarget: string,
  canonicalWorkspace: string,
): boolean {
  const relRaw = path.relative(canonicalWorkspace, canonicalTarget);
  const rel = relRaw.split(path.sep).join('/').toLowerCase();
  const segments = rel.split('/').filter(Boolean);
  const base = segments[segments.length - 1] ?? '';

  // Any depth `.git` directory OR `.git` file (worktree/submodule pointer)
  if (segments.includes('.git')) return true;
  if (base === '.gitmodules') return true;

  // Agent/MCP config & persistent prompt-injection surfaces
  if (base === '.mcp.json') return true;
  if (segments.includes('.claude')) return true;
  if (base === 'claude.md' || base === 'agents.md') return true;

  // CI/CD workflows & shell/env auto-exec configs
  if (rel.startsWith('.github/workflows/') || rel.includes('/.github/workflows/')) return true;
  if (base === '.envrc' || base === '.env' || base.startsWith('.env.') || base.endsWith('.env')) return true;

  // Package manifests, lockfiles, IDE tasks, git hooks, build recipes
  if (
    base === 'package.json'
    || base === 'package-lock.json'
    || base === 'pnpm-lock.yaml'
    || base === 'yarn.lock'
    || base === '.npmrc'
    || base.startsWith('.yarnrc')
    || base === 'makefile'
  ) {
    return true;
  }
  if (segments.includes('.vscode') || segments.includes('.husky')) return true;

  return false;
}

/**
 * Hard workspace-boundary check for Read / Write / Edit / Grep / Glob.
 *
 * Must run BEFORE `PERMISSION_SAFE_TOOLS` short-circuit and BEFORE session
 * rules so neither `safe_read` nor "Allow for session" can bypass it.
 *
 * Returns `null` when the target stays inside the verified workspace (or when
 * `mode === 'trust'`). Returns a `hardCheck: true` `ask`/`deny` result on
 * missing workingDirectory or workspace escape.
 */
export function checkWorkspaceBoundary(
  toolName: string,
  input: unknown,
  options: { workingDirectory?: string; mode: PermissionMode },
): PermissionCheckResult | null {
  if (!WORKSPACE_BOUNDED_TOOLS.has(toolName)) return null;
  if (options.mode === 'trust') return null;

  const isWrite = WRITE_TOOLS.has(toolName);
  const canonicalWorkspace = resolveValidWorkingDirectory(options.workingDirectory);
  if (!canonicalWorkspace) {
    return {
      action: options.mode === 'explore' && isWrite ? 'deny' : 'ask',
      reason: 'Working directory is unavailable; explicit approval is required.',
      hardCheck: true,
    };
  }

  const rawTarget = extractTargetPath(toolName, input);
  const resolvedTarget = rawTarget
    ? (path.isAbsolute(rawTarget) ? path.resolve(rawTarget) : path.resolve(canonicalWorkspace, rawTarget))
    : canonicalWorkspace;
  const canonicalTarget = resolveCanonicalPathSync(resolvedTarget);

  if (!isInsideCanonicalDir(canonicalTarget, canonicalWorkspace)) {
    return {
      action: options.mode === 'explore' && isWrite ? 'deny' : 'ask',
      reason: `Path "${rawTarget ?? resolvedTarget}" is outside the workspace.`,
      hardCheck: true,
    };
  }

  return null;
}

// ── Public API ──────────────────────────────────────────────────

/**
 * Check whether a tool invocation should be allowed.
 *
 * Hard checks (ALWAYS_ASK_TOOLS, isDangerousCommand, workspace boundary,
 * sensitive write paths, explore deny floor) ALWAYS run before and take
 * precedence over session/user rules.
 */
export function checkPermission(
  toolName: string,
  input: unknown,
  mode: PermissionMode = 'normal',
  userRules: PermissionRule[] = [],
  context?: PermissionCheckContext,
): PermissionCheckResult {
  // 1. Interactive tools — always ask regardless of mode
  if (ALWAYS_ASK_TOOLS.has(toolName)) {
    return {
      action: 'ask',
      reason: `${toolName} requires user interaction`,
      hardCheck: true,
    };
  }

  // 2. Bash dangerous command hard check — always ask regardless of mode or session rules
  if (toolName === 'Bash' && input && typeof input === 'object' && 'command' in input) {
    const command = String((input as { command: unknown }).command ?? '');
    if (isDangerousCommand(command)) {
      return {
        action: 'ask',
        reason: `Potentially dangerous command detected. Please confirm: ${command}`,
        hardCheck: true,
      };
    }
  }

  // 3. Workspace boundary & sensitive write hard checks (non-trust modes)
  if (mode !== 'trust') {
    const boundaryHit = checkWorkspaceBoundary(toolName, input, {
      workingDirectory: context?.workingDirectory,
      mode,
    });
    if (boundaryHit) return boundaryHit;

    if (WRITE_TOOLS.has(toolName)) {
      const canonicalWorkspace = resolveValidWorkingDirectory(context?.workingDirectory);
      const rawTarget = extractTargetPath(toolName, input);
      if (canonicalWorkspace && rawTarget) {
        const resolvedTarget = path.isAbsolute(rawTarget)
          ? path.resolve(rawTarget)
          : path.resolve(canonicalWorkspace, rawTarget);
        const canonicalTarget = resolveCanonicalPathSync(resolvedTarget);
        if (isSensitiveWritePath(canonicalTarget, canonicalWorkspace)) {
          return {
            action: mode === 'explore' ? 'deny' : 'ask',
            reason: `Sensitive or executable configuration path "${rawTarget}" requires explicit approval.`,
            hardCheck: true,
          };
        }
      }
    }
  }

  // 4. Bash evaluation: strict single-command pure-args allowlist; explore denies non-allowlisted
  if (toolName === 'Bash') {
    if (mode === 'trust') {
      return { action: 'allow' };
    }
    const command = input && typeof input === 'object' && 'command' in input
      ? String((input as { command: unknown }).command ?? '')
      : '';
    if (isStrictlySafeReadOnlyCommand(command, context?.workingDirectory)) {
      return { action: 'allow' };
    }
    if (mode === 'explore') {
      return {
        action: 'deny',
        reason: 'Command is not in the read-only explore allowlist.',
        hardCheck: true,
      };
    }
    // Normal mode: fall through to NORMAL_RULES + session/user rules
    // (dangerous commands were already intercepted at step 2 with hardCheck: true).
    const matchPattern = extractMatchPattern(toolName, input);
    const match = findLastMatchingRule([...NORMAL_RULES, ...userRules], toolName, matchPattern);
    return match ? { action: match.action } : { action: 'ask', reason: 'No matching permission rule' };
  }

  // 5. Explore mode deny floor: session/user rules can NEVER turn an explore deny into allow
  if (mode === 'explore') {
    const matchPattern = extractMatchPattern(toolName, input);
    const baseMatch = findLastMatchingRule(EXPLORE_RULES, toolName, matchPattern);
    if (baseMatch?.action === 'deny') {
      return {
        action: 'deny',
        reason: `${toolName} is not allowed in explore mode.`,
        hardCheck: true,
      };
    }
    if (baseMatch) {
      return { action: baseMatch.action };
    }
    return { action: 'ask', reason: 'No matching permission rule' };
  }

  // 6. Normal / trust rule evaluation
  const modeRules = getModeRules(mode);
  const allRules = [...modeRules, ...userRules];
  const matchPattern = extractMatchPattern(toolName, input);
  const match = findLastMatchingRule(allRules, toolName, matchPattern);

  if (match) {
    return { action: match.action };
  }

  return { action: 'ask', reason: 'No matching permission rule' };
}

/**
 * Check if a bash command is dangerous (always requires confirmation).
 */
export function isDangerousCommand(command: string): boolean {
  return DANGEROUS_PATTERNS.some(pattern => pattern.test(command));
}

// ── Internal ────────────────────────────────────────────────────

function getModeRules(mode: PermissionMode): PermissionRule[] {
  switch (mode) {
    case 'explore': return EXPLORE_RULES;
    case 'normal': return NORMAL_RULES;
    case 'trust': return TRUST_RULES;
    default: return NORMAL_RULES;
  }
}

function extractMatchPattern(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '*';

  if (toolName === 'Bash' && 'command' in input) {
    return (input as { command: string }).command;
  }

  if ('file_path' in input) {
    return (input as { file_path: string }).file_path;
  }

  if ('path' in input) {
    return (input as { path: string }).path;
  }

  return '*';
}

function findLastMatchingRule(
  rules: PermissionRule[],
  toolName: string,
  matchPattern: string,
): PermissionRule | undefined {
  let lastMatch: PermissionRule | undefined;

  for (const rule of rules) {
    if (wildcardMatch(toolName, rule.permission) && wildcardMatch(matchPattern, rule.pattern)) {
      lastMatch = rule;
    }
  }

  return lastMatch;
}

function wildcardMatch(str: string, pattern: string): boolean {
  if (pattern === '*') return true;

  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');

  return new RegExp(`^${escaped}$`, 'i').test(str);
}
