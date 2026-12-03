import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { AssistantWorkspaceState, AssistantWorkspaceFiles, AssistantWorkspaceFilesV2, SearchResult } from '@/types';
import { getLocalDateString } from '@/lib/utils';
import { HEARTBEAT_TEMPLATE, isWithinActiveHours } from './heartbeat';
import { inferTaxonomyFromDirs, loadTaxonomy, saveTaxonomy } from '@/lib/workspace-taxonomy';

const DEFAULT_STATE: AssistantWorkspaceState = {
  onboardingComplete: false,
  lastHeartbeatDate: null,
  heartbeatEnabled: false,
  schemaVersion: 5,
};

const STATE_DIR = '.assistant';
const STATE_FILE = 'state.json';
const MEMORY_DAILY_DIR = 'memory/daily';
const CANONICAL_INSTRUCTIONS_FILE = 'instructions.md';
const NATIVE_INSTRUCTION_MIRRORS = ['CLAUDE.md', 'AGENTS.md'] as const;
const MANAGED_MIRROR_HEADER = /^<!-- codepilot-managed-instructions\r?\nsource: instructions\.md\r?\ncontent-sha256: ([a-f0-9]{64})\r?\n-->\r?\n/;

// Canonical filenames — neutral instructions.md for new workspaces, with
// legacy Claude/Agent-specific names kept as read-compatible fallbacks.
const FILE_MAP: Record<keyof AssistantWorkspaceFiles, string[]> = {
  claude: [CANONICAL_INSTRUCTIONS_FILE, 'claude.md', 'Claude.md', 'CLAUDE.md', 'AGENTS.md'],
  soul: ['soul.md', 'Soul.md', 'SOUL.md'],
  user: ['user.md', 'User.md', 'USER.md', 'PROFILE.md'],
  memory: ['memory.md', 'Memory.md', 'MEMORY.md'],
};

// Templates for initialization
const FILE_TEMPLATES: Record<keyof AssistantWorkspaceFiles, string> = {
  claude: '# Rules\n\n## Time Awareness\n任何涉及时间的场景，先用 date 命令确认当前时间，不要凭记忆猜测。\n\n## Memory Rules\n- 用户说"记一下"或"记住"：保留原文存笔记，不添加 TODO，不"发挥"，不改写\n- 重要决策和稳定偏好 → 写入 memory.md（追加，不覆写）\n- 日常工作记录 → 写入 memory/daily/{日期}.md\n- 修改 soul.md / user.md / instructions.md → 必须告知用户\n\n## Document Organization\n- 双向链接：使用 [[文件名]] 创建文档之间的链接\n- 反向链接：追踪哪些文档引用了当前文档\n- 标签系统：使用 #标签 进行分类和检索\n- 属性标记：在文档顶部使用 YAML frontmatter 添加元数据\n- 少用文件夹层级，多用标签和链接做组织\n\n## Writing Constraints\n- 不使用空泛修饰词（核心能力、关键、彰显、赋能、驱动…）\n- 不使用"不是...而是..."对比句式，除非用户要求\n- 输出内容以实用为主，不添加不必要的修饰\n\n## Safety\n- 修改身份文件（soul/user/instructions.md）后必须通知用户具体改了什么\n- memory.md 只追加，不覆写已有内容\n- 不在记忆文件中存储密码、API key 等敏感信息\n',
  soul: '# Soul\n\n<!-- Assistant personality and style go here -->\n',
  user: '# User Profile\n\n<!-- User preferences and information go here -->\n',
  memory: '# Memory\n\n<!-- Long-term facts and notes go here -->\n',
};

const PER_FILE_LIMIT = 8000;
const HEAD_SIZE = 6000;
const TAIL_SIZE = 1800;
const TOTAL_PROMPT_LIMIT = 40000;

function resolveFile(dir: string, key: keyof AssistantWorkspaceFiles): { filePath: string; exists: boolean } {
  for (const variant of FILE_MAP[key]) {
    const filePath = path.join(dir, variant);
    if (fs.existsSync(filePath)) {
      return { filePath, exists: true };
    }
  }
  return { filePath: path.join(dir, FILE_MAP[key][0]), exists: false };
}

export type InstructionMirrorStatus = 'missing' | 'synced' | 'stale' | 'modified' | 'unmanaged';

export interface InstructionMirrorInspection {
  fileName: (typeof NATIVE_INSTRUCTION_MIRRORS)[number];
  status: InstructionMirrorStatus;
}

export interface InstructionMirrorsInspection {
  canonicalExists: boolean;
  mirrors: InstructionMirrorInspection[];
  conflicts: string[];
}

export interface InstructionMirrorsReconcileResult extends InstructionMirrorsInspection {
  created: string[];
  updated: string[];
}

function normalizeInstructionLineEndings(content: string): string {
  return content.replace(/\r\n/g, '\n');
}

function instructionHash(content: string): string {
  return crypto.createHash('sha256').update(normalizeInstructionLineEndings(content), 'utf8').digest('hex');
}

function renderManagedInstructionMirror(content: string): string {
  return [
    '<!-- codepilot-managed-instructions',
    `source: ${CANONICAL_INSTRUCTIONS_FILE}`,
    `content-sha256: ${instructionHash(content)}`,
    '-->',
    content,
  ].join('\n');
}

function sameFile(left: string, right: string): boolean {
  try {
    const leftStat = fs.statSync(left);
    const rightStat = fs.statSync(right);
    return leftStat.dev === rightStat.dev && leftStat.ino === rightStat.ino;
  } catch {
    return false;
  }
}

function inspectInstructionMirror(
  dir: string,
  fileName: (typeof NATIVE_INSTRUCTION_MIRRORS)[number],
  canonicalContent: string,
): InstructionMirrorInspection {
  const canonicalPath = path.join(dir, CANONICAL_INSTRUCTIONS_FILE);
  const mirrorPath = path.join(dir, fileName);
  if (!fs.existsSync(mirrorPath)) {
    return { fileName, status: 'missing' };
  }
  if (sameFile(canonicalPath, mirrorPath)) {
    return { fileName, status: 'synced' };
  }
  try {
    // A link to the canonical file is accepted above. Any other symlink is
    // user-owned topology; never replace the link merely because its current
    // target happens to contain a managed-looking header.
    if (fs.lstatSync(mirrorPath).isSymbolicLink()) {
      return { fileName, status: 'unmanaged' };
    }
  } catch {
    return { fileName, status: 'unmanaged' };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(mirrorPath, 'utf8');
  } catch {
    return { fileName, status: 'unmanaged' };
  }
  const header = raw.match(MANAGED_MIRROR_HEADER);
  if (!header) {
    return { fileName, status: 'unmanaged' };
  }
  const body = raw.slice(header[0].length);
  const recordedHash = header[1];
  if (instructionHash(body) !== recordedHash) {
    return { fileName, status: 'modified' };
  }
  return {
    fileName,
    status: instructionHash(canonicalContent) === recordedHash ? 'synced' : 'stale',
  };
}

/** Read-only status used by Settings and Runtime ownership gates. */
export function inspectInstructionMirrors(dir: string): InstructionMirrorsInspection {
  const canonicalPath = path.join(dir, CANONICAL_INSTRUCTIONS_FILE);
  if (!fs.existsSync(canonicalPath)) {
    return {
      canonicalExists: false,
      mirrors: NATIVE_INSTRUCTION_MIRRORS.map((fileName) => ({
        fileName,
        status: fs.existsSync(path.join(dir, fileName)) ? 'unmanaged' : 'missing',
      })),
      // A legacy workspace without instructions.md remains valid and no-touch.
      conflicts: [],
    };
  }

  const canonicalContent = fs.readFileSync(canonicalPath, 'utf8');
  const mirrors = NATIVE_INSTRUCTION_MIRRORS.map((fileName) =>
    inspectInstructionMirror(dir, fileName, canonicalContent));
  return {
    canonicalExists: true,
    mirrors,
    conflicts: mirrors
      .filter((mirror) => mirror.status === 'modified' || mirror.status === 'unmanaged')
      .map((mirror) => mirror.fileName),
  };
}

function atomicWriteManagedMirror(targetPath: string, content: string): void {
  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, content, 'utf8');
    fs.renameSync(tempPath, targetPath);
  } finally {
    try { fs.unlinkSync(tempPath); } catch { /* already renamed or never created */ }
  }
}

/**
 * Keep framework-native entry files aligned with the neutral truth source.
 * Any unmanaged or manually edited mirror freezes the whole pair so CodePilot
 * never overwrites user-authored rules or leaves Claude/Codex on two versions.
 */
export function reconcileInstructionMirrors(dir: string): InstructionMirrorsReconcileResult {
  const before = inspectInstructionMirrors(dir);
  const created: string[] = [];
  const updated: string[] = [];
  if (!before.canonicalExists || before.conflicts.length > 0) {
    return { ...before, created, updated };
  }

  const canonicalContent = fs.readFileSync(path.join(dir, CANONICAL_INSTRUCTIONS_FILE), 'utf8');
  const rendered = renderManagedInstructionMirror(canonicalContent);
  for (const mirror of before.mirrors) {
    if (mirror.status !== 'missing' && mirror.status !== 'stale') continue;
    const targetPath = path.join(dir, mirror.fileName);
    // Re-check immediately before the write. A concurrently created or edited
    // file becomes a conflict on the next inspection instead of being replaced.
    const current = inspectInstructionMirror(dir, mirror.fileName, canonicalContent);
    if (current.status !== mirror.status) continue;
    if (mirror.status === 'missing') {
      try {
        fs.writeFileSync(targetPath, rendered, { encoding: 'utf8', flag: 'wx' });
        created.push(targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } else {
      atomicWriteManagedMirror(targetPath, rendered);
      updated.push(targetPath);
    }
  }

  const after = inspectInstructionMirrors(dir);
  return { ...after, created, updated };
}

// ==========================================
// Daily Memory
// ==========================================

function resolveCanonicalAllowingMissing(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isInsideCanonicalBase(candidate: string, realBase: string): boolean {
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const normBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase;
  const rel = path.relative(normBase, normCandidate);
  return rel !== '' && rel !== '.' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Verify that `targetPath` resolves strictly inside `workspaceDir` (#669).
 *
 * - Rejects live OR dangling symlinks whose resolved target falls outside
 *   `workspaceDir` (e.g. a dangling `soul.md -> /outside/pwned.txt`).
 * - Allows internal symlinks whose resolved target stays strictly inside
 *   `workspaceDir` (e.g. `.assistant` or `memory/daily` linked to a subfolder
 *   within the workspace).
 * - Handles a deleted/not-yet-created `workspaceDir` gracefully so callers like
 *   `saveState` / `ensureDailyDir` can still recreate the directory tree.
 */
export function assertSafeWorkspaceWriteTarget(
  targetPath: string,
  workspaceDir: string,
): string {
  const realBase = resolveCanonicalAllowingMissing(workspaceDir);
  const absTarget = path.resolve(targetPath);
  // Compare against both canonical and logical workspaceDir in case workspaceDir
  // itself traverses a symlink (e.g. macOS /var -> /private/var).
  const relFromReal = path.relative(realBase, absTarget);
  const relFromLogical = path.relative(path.resolve(workspaceDir), absTarget);
  const rel =
    !relFromReal.startsWith('..') && !path.isAbsolute(relFromReal)
      ? relFromReal
      : relFromLogical;

  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside workspace: ${targetPath}`);
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = realBase;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    cursor = path.join(cursor, seg);
    let hops = 0;
    while (true) {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cursor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          // Remaining segments do not exist yet; return resolved path under verified cursor.
          const rest = segments.slice(i + 1);
          const finalPath = rest.length > 0 ? path.join(cursor, ...rest) : cursor;
          if (!isInsideCanonicalBase(finalPath, realBase)) {
            throw new Error(`Refusing to write outside workspace: ${targetPath}`);
          }
          return finalPath;
        }
        throw err;
      }

      if (!st.isSymbolicLink()) break;
      if (++hops > 16) {
        throw new Error(`Refusing to write through symlink loop inside workspace: ${seg}`);
      }
      // Follow one symlink hop (handles both live and dangling symlinks).
      let resolvedHop: string;
      try {
        resolvedHop = fs.realpathSync(cursor);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(`Refusing to write through unresolvable symlink inside workspace: ${seg}`);
        }
        const linkTarget = fs.readlinkSync(cursor);
        const hopAbs = path.resolve(path.dirname(cursor), linkTarget);
        resolvedHop = resolveCanonicalAllowingMissing(hopAbs);
      }
      if (!isInsideCanonicalBase(resolvedHop, realBase)) {
        throw new Error(`Refusing to write through symlink escaping workspace: ${seg}`);
      }
      cursor = resolvedHop;
    }
  }

  if (!isInsideCanonicalBase(cursor, realBase)) {
    throw new Error(`Refusing to write outside workspace: ${targetPath}`);
  }
  return cursor;
}

export function ensureDailyDir(dir: string): string {
  const dailyDir = assertSafeWorkspaceWriteTarget(path.join(dir, MEMORY_DAILY_DIR), dir);
  if (!fs.existsSync(dailyDir)) {
    fs.mkdirSync(dailyDir, { recursive: true });
  }
  return dailyDir;
}

export function writeDailyMemory(dir: string, date: string, content: string): string {
  const dailyDir = ensureDailyDir(dir);
  const filePath = assertSafeWorkspaceWriteTarget(path.join(dailyDir, `${date}.md`), dir);
  fs.writeFileSync(filePath, content, 'utf-8');
  return filePath;
}

export function loadDailyMemories(dir: string, count = 2): Array<{ date: string; content: string }> {
  const dailyDir = path.join(dir, MEMORY_DAILY_DIR);
  if (!fs.existsSync(dailyDir)) return [];

  try {
    const files = fs.readdirSync(dailyDir)
      .filter(f => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .sort()
      .reverse()
      .slice(0, count);

    return files.map(f => ({
      date: f.replace('.md', ''),
      content: fs.readFileSync(path.join(dailyDir, f), 'utf-8'),
    }));
  } catch {
    return [];
  }
}

// ==========================================
// State Migration
// ==========================================

export function migrateStateV1ToV2(dir: string): void {
  // Read state directly (not via loadState, which triggers migration recursively)
  let state: AssistantWorkspaceState;
  try {
    const statePath = path.join(dir, STATE_DIR, STATE_FILE);
    const raw = fs.readFileSync(statePath, 'utf-8');
    state = JSON.parse(raw) as AssistantWorkspaceState;
  } catch {
    return; // No state file, nothing to migrate
  }

  if (state.schemaVersion >= 2) return;

  // Create daily memory directory
  ensureDailyDir(dir);

  // Create Inbox if not exists
  const inboxDir = assertSafeWorkspaceWriteTarget(path.join(dir, 'Inbox'), dir);
  if (!fs.existsSync(inboxDir)) {
    fs.mkdirSync(inboxDir, { recursive: true });
  }

  // Update schema version
  state.schemaVersion = 2;
  saveState(dir, state);
}

/**
 * Migrate schema v2 → v3: normalize lastCheckInDate from UTC to local.
 *
 * Before v3, lastCheckInDate was written as `new Date().toISOString().slice(0, 10)`
 * which is a UTC date. After v3 it's written via `getLocalDateString()`.
 *
 * For users east/west of UTC, the old UTC date can differ from the local date
 * by ±1 day. We only rewrite the stored date if it matches today's UTC date —
 * meaning the user checked in "today" under the old semantics and the value
 * just needs normalizing to local. Clearly-past dates are left as-is so the
 * user correctly receives their next check-in.
 *
 * Edge cases that the migration cannot resolve (e.g. check-in written during
 * the UTC/local day-boundary mismatch window, but migration runs after UTC
 * midnight) are handled by a runtime compat fallback in needsDailyCheckIn.
 */
export function migrateStateV2ToV3(dir: string): void {
  let state: AssistantWorkspaceState;
  try {
    const statePath = path.join(dir, STATE_DIR, STATE_FILE);
    const raw = fs.readFileSync(statePath, 'utf-8');
    state = JSON.parse(raw) as AssistantWorkspaceState;
  } catch {
    return;
  }

  if (state.schemaVersion >= 3) return;

  if (state.lastCheckInDate) {
    const utcToday = new Date().toISOString().slice(0, 10);
    // Only normalize if the stored UTC date is "today" — the ambiguous case
    // where the user checked in today but the UTC/local date may differ.
    // Past dates are left untouched so needsDailyCheckIn triggers correctly.
    if (state.lastCheckInDate === utcToday) {
      state.lastCheckInDate = getLocalDateString();
    }
  }

  state.schemaVersion = 3;
  saveState(dir, state);
}

/**
 * v3→v4 migration: reset dailyCheckInEnabled to false for all users.
 * Previously the default was implicitly "enabled" (undefined treated as true).
 * Now the default is explicitly false — users must opt-in.
 */
export function migrateStateV3ToV4(dir: string): void {
  let state: AssistantWorkspaceState;
  try {
    const statePath = path.join(dir, STATE_DIR, STATE_FILE);
    const raw = fs.readFileSync(statePath, 'utf-8');
    state = JSON.parse(raw) as AssistantWorkspaceState;
  } catch {
    return;
  }

  if (state.schemaVersion >= 4) return;

  state.dailyCheckInEnabled = false;
  state.schemaVersion = 4;
  saveState(dir, state);
}

/**
 * v4→v5 migration: rename check-in fields to heartbeat fields.
 * lastCheckInDate → lastHeartbeatDate, dailyCheckInEnabled → heartbeatEnabled.
 */
function migrateStateV4ToV5(dir: string): void {
  let state: AssistantWorkspaceState;
  try {
    const statePath = path.join(dir, STATE_DIR, STATE_FILE);
    const fileContent = fs.readFileSync(statePath, 'utf-8');
    state = JSON.parse(fileContent) as AssistantWorkspaceState;
  } catch {
    return;
  }

  if (state.schemaVersion >= 5) return;

  // Work with raw parsed object to safely rename fields across schema versions
  const raw = state as unknown as Record<string, unknown>;

  // Rename lastCheckInDate → lastHeartbeatDate
  if ('lastCheckInDate' in raw && !('lastHeartbeatDate' in raw)) {
    raw.lastHeartbeatDate = raw.lastCheckInDate ?? null;
  }
  if (!('lastHeartbeatDate' in raw)) {
    raw.lastHeartbeatDate = null;
  }

  // Rename dailyCheckInEnabled → heartbeatEnabled
  if ('dailyCheckInEnabled' in raw && !('heartbeatEnabled' in raw)) {
    raw.heartbeatEnabled = raw.dailyCheckInEnabled ?? false;
  }
  if (!('heartbeatEnabled' in raw)) {
    raw.heartbeatEnabled = false;
  }

  state.schemaVersion = 5;
  saveState(dir, state);
}

// ==========================================
// Root Docs
// ==========================================

export function generateRootDocs(dir: string): string[] {
  const generated: string[] = [];

  // Scan top-level entries
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return generated;
  }

  const subdirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.'));
  const files = entries.filter(e => e.isFile());

  const startMarker = '<!-- AI_GENERATED_START -->';
  const endMarker = '<!-- AI_GENERATED_END -->';

  // README.ai.md — workspace purpose + categories + structure
  const dirList = subdirs.map(d => `- **${d.name}/** — directory`).join('\n');
  const fileList = files
    .filter(f => !f.name.startsWith('.'))
    .map(f => `- ${f.name}`)
    .join('\n');

  const readmeContent = `${startMarker}
# Workspace Overview

## Directories
${dirList || '(none)'}

## Root Files
${fileList || '(none)'}

## Structure
This workspace contains ${subdirs.length} directories and ${files.length} root files.
${endMarker}`;

  const readmePath = path.join(dir, 'README.ai.md');
  writeAiDoc(readmePath, readmeContent, startMarker, endMarker, dir);
  generated.push(readmePath);

  // PATH.ai.md — directory tree + role map
  const treeLines = [
    `${startMarker}`,
    `# Workspace Path Index`,
    '',
    `Base: \`${dir}\``,
    '',
  ];
  for (const d of subdirs) {
    treeLines.push(`- \`${d.name}/\``);
  }
  for (const f of files.filter(f => !f.name.startsWith('.'))) {
    treeLines.push(`- \`${f.name}\``);
  }
  treeLines.push(endMarker);

  const pathFilePath = path.join(dir, 'PATH.ai.md');
  writeAiDoc(pathFilePath, treeLines.join('\n'), startMarker, endMarker, dir);
  generated.push(pathFilePath);

  return generated;
}

function writeAiDoc(
  filePath: string,
  content: string,
  startMarker: string,
  endMarker: string,
  workspaceDir: string,
): void {
  const safePath = assertSafeWorkspaceWriteTarget(filePath, workspaceDir);
  if (fs.existsSync(safePath)) {
    const existing = fs.readFileSync(safePath, 'utf-8');
    const startIdx = existing.indexOf(startMarker);
    const endIdx = existing.indexOf(endMarker);
    if (startIdx !== -1 && endIdx !== -1) {
      const updated = existing.slice(0, startIdx) + content + existing.slice(endIdx + endMarker.length);
      fs.writeFileSync(safePath, updated, 'utf-8');
    } else {
      fs.writeFileSync(safePath, content + '\n', 'utf-8');
    }
  } else {
    fs.writeFileSync(safePath, content + '\n', { encoding: 'utf-8', flag: 'wx' });
  }
}

// ==========================================
// Validation & Initialization
// ==========================================

export function validateWorkspace(dir: string): {
  exists: boolean;
  files: Record<keyof AssistantWorkspaceFiles, { exists: boolean; path: string | null; size: number }>;
} {
  const dirExists = fs.existsSync(dir);
  const keys = Object.keys(FILE_MAP) as Array<keyof AssistantWorkspaceFiles>;
  const files = {} as Record<keyof AssistantWorkspaceFiles, { exists: boolean; path: string | null; size: number }>;

  for (const key of keys) {
    if (!dirExists) {
      files[key] = { exists: false, path: null, size: 0 };
      continue;
    }
    const resolved = resolveFile(dir, key);
    if (resolved.exists) {
      const stat = fs.statSync(resolved.filePath);
      files[key] = { exists: true, path: resolved.filePath, size: stat.size };
    } else {
      files[key] = { exists: false, path: null, size: 0 };
    }
  }

  return { exists: dirExists, files };
}

export function initializeWorkspace(dir: string): string[] {
  const stateDir = assertSafeWorkspaceWriteTarget(path.join(dir, STATE_DIR), dir);
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }

  const created: string[] = [];

  // Detect if this is an existing directory with content
  let existingEntries: fs.Dirent[] = [];
  try {
    existingEntries = fs.readdirSync(dir, { withFileTypes: true });
  } catch { /* empty */ }
  const hasExistingContent = existingEntries.some(
    e => !e.name.startsWith('.') && e.name !== 'Inbox' && e.name !== 'memory'
  );

  // Create core workspace files (only if missing); guard against dangling or
  // live symlinks pointing outside the workspace (#669).
  const keys = Object.keys(FILE_MAP) as Array<keyof AssistantWorkspaceFiles>;
  for (const key of keys) {
    const resolved = resolveFile(dir, key);
    if (!resolved.exists) {
      const canonicalPath = path.join(dir, FILE_MAP[key][0]);
      const safePath = assertSafeWorkspaceWriteTarget(canonicalPath, dir);
      fs.writeFileSync(safePath, FILE_TEMPLATES[key], { encoding: 'utf-8', flag: 'wx' });
      created.push(canonicalPath);
    }
  }

  // A fresh neutral workspace also exposes native discovery files for Claude
  // Code and Codex. Existing legacy workspaces have no instructions.md and
  // therefore remain strictly no-touch. Managed mirrors update only while
  // their provenance hash proves the user has not edited them independently.
  const mirrorResult = reconcileInstructionMirrors(dir);
  created.push(...mirrorResult.created);
  if (mirrorResult.conflicts.length > 0) {
    console.warn('[assistant-workspace] Instruction mirror conflict; auto-sync paused', {
      files: mirrorResult.conflicts,
    });
  }

  // Create V2 directories
  ensureDailyDir(dir);
  const inboxDir = assertSafeWorkspaceWriteTarget(path.join(dir, 'Inbox'), dir);
  if (!fs.existsSync(inboxDir)) {
    fs.mkdirSync(inboxDir, { recursive: true });
  }

  // Create HEARTBEAT.md if not exists (V3)
  const heartbeatPath = path.join(dir, 'HEARTBEAT.md');
  const safeHeartbeatPath = assertSafeWorkspaceWriteTarget(heartbeatPath, dir);
  if (!fs.existsSync(safeHeartbeatPath)) {
    fs.writeFileSync(safeHeartbeatPath, HEARTBEAT_TEMPLATE, { encoding: 'utf-8', flag: 'wx' });
    created.push(heartbeatPath);
  }

  // State file
  const statePath = path.join(stateDir, STATE_FILE);
  if (!fs.existsSync(statePath)) {
    saveState(dir, { ...DEFAULT_STATE });
  } else {
    // Migrate existing state through all schema versions
    migrateStateV1ToV2(dir);
    migrateStateV2ToV3(dir);
    migrateStateV3ToV4(dir);
    migrateStateV4ToV5(dir);
  }

  // For existing directories, generate root docs and infer taxonomy
  if (hasExistingContent) {
    generateRootDocs(dir);
    try {
      // Was lazy `require('@/lib/workspace-taxonomy')`; converted to static
      // import after Turbopack's CJS↔ESM interop broke similar destructuring
      // elsewhere in the codebase. workspace-taxonomy doesn't import this
      // module back, so no circular-dep concern.
      const taxonomy = loadTaxonomy(dir);
      if (taxonomy.categories.length === 0) {
        const inferred = inferTaxonomyFromDirs(dir);
        if (inferred.length > 0) {
          taxonomy.categories = inferred;
          saveTaxonomy(dir, taxonomy);
        }
      }
    } catch {
      // taxonomy module not available, skip
    }
  }

  return created;
}

// ==========================================
// File Loading
// ==========================================

export function truncateContent(content: string, limit: number): string {
  if (content.length <= limit) return content;
  const headSize = Math.min(HEAD_SIZE, Math.floor(limit * 0.75));
  const tailSize = Math.min(TAIL_SIZE, limit - headSize - 30);
  return content.slice(0, headSize) + '\n\n[...truncated...]\n\n' + content.slice(-tailSize);
}

export function loadWorkspaceFiles(dir: string): AssistantWorkspaceFilesV2 {
  const result: AssistantWorkspaceFilesV2 = {};
  const keys = Object.keys(FILE_MAP) as Array<keyof AssistantWorkspaceFiles>;
  const instructionMirrors = inspectInstructionMirrors(dir);

  for (const key of keys) {
    const resolved = resolveFile(dir, key);
    if (resolved.exists) {
      const content = fs.readFileSync(resolved.filePath, 'utf-8');
      result[key] = truncateContent(content, PER_FILE_LIMIT);
      if (key === 'claude') {
        const selectedIsCanonical = path.basename(resolved.filePath) === CANONICAL_INSTRUCTIONS_FILE;
        const claudeMirror = instructionMirrors.mirrors.find((mirror) => mirror.fileName === 'CLAUDE.md');
        const codexMirror = instructionMirrors.mirrors.find((mirror) => mirror.fileName === 'AGENTS.md');
        // A clean managed mirror is semantically the same source even though
        // it is not the same inode. Legacy workspaces retain the original
        // filesystem-identity rule and are never rewritten.
        result.rulesFileNativeClaude = selectedIsCanonical
          ? claudeMirror?.status === 'synced'
          : sameFile(resolved.filePath, path.join(dir, 'CLAUDE.md'));
        result.rulesFileNativeCodex = selectedIsCanonical
          ? codexMirror?.status === 'synced'
          : sameFile(resolved.filePath, path.join(dir, 'AGENTS.md'));
        result.rulesMirrorConflicts = instructionMirrors.conflicts;
      }
    }
  }

  // Daily memories and root docs are now accessed via MCP tools
  // (codepilot_memory_search / codepilot_memory_get), not loaded into system prompt.

  // Load HEARTBEAT.md
  const heartbeatPath = path.join(dir, 'HEARTBEAT.md');
  if (fs.existsSync(heartbeatPath)) {
    result.heartbeatMd = fs.readFileSync(heartbeatPath, 'utf-8');
  }

  result.rootDir = dir;

  return result;
}

/**
 * Decide whether CodePilot may omit the canonical rules fragment because the
 * active Runtime has a proven native project-doc owner.
 *
 * Claude Code is the only proven owner today (real CLI POC with project
 * settingSources). Codex intentionally returns false even for a synced
 * AGENTS.md mirror: non-git cwd discovery and project_doc_max_bytes=0 have not
 * been proven, so duplicate delivery is safer than silently losing rules.
 */
export function shouldOmitCanonicalRules(
  nativeProjectRulesOwner: 'claude_code' | 'codex_runtime' | undefined,
  files: Pick<AssistantWorkspaceFilesV2, 'rulesFileNativeClaude' | 'rulesFileNativeCodex'>,
): boolean {
  return nativeProjectRulesOwner === 'claude_code' && files.rulesFileNativeClaude === true;
}

// ==========================================
// Budget-Aware Prompt Assembly (V2)
// ==========================================

interface PromptSection {
  tag: string;
  content: string;
  priority: number; // lower = higher priority
  maxSize: number;
}

export function assembleWorkspacePrompt(
  files: AssistantWorkspaceFilesV2,
  retrievalResults?: SearchResult[],
  options?: { omitRules?: boolean },
): string {
  const sections: PromptSection[] = [];

  // Identity layer only (instructions + soul + user). `files.claude` is a
  // compatibility field for old callers; the prompt role itself is neutral
  // so retention never depends on a framework-named internal key.
  // Memory, daily memories, root docs, and retrieval results are now
  // accessed via codepilot_memory_search / codepilot_memory_get MCP tools
  // instead of being stuffed into the system prompt.
  if (files.claude && !options?.omitRules) {
    sections.push({ tag: 'instructions', content: files.claude, priority: 1, maxSize: PER_FILE_LIMIT });
  }
  if (files.soul) {
    sections.push({ tag: 'soul', content: files.soul, priority: 1, maxSize: PER_FILE_LIMIT });
  }
  if (files.user) {
    sections.push({ tag: 'user', content: files.user, priority: 1, maxSize: PER_FILE_LIMIT });
  }

  if (sections.length === 0) return '';

  // Sort by priority
  sections.sort((a, b) => a.priority - b.priority);

  // Budget-aware assembly
  let totalSize = 0;
  const included: string[] = [];
  const wrapperOverhead = 50; // <assistant-workspace> tags

  for (const section of sections) {
    const sectionContent = truncateContent(section.content, section.maxSize);
    const sectionSize = sectionContent.length + section.tag.length * 2 + 10; // tag overhead

    if (totalSize + sectionSize + wrapperOverhead > TOTAL_PROMPT_LIMIT) {
      // Drop low-priority content on overflow, but never drop the canonical
      // instruction role (regardless of which legacy filename supplied it).
      if (section.tag === 'instructions') {
        // Force include instructions even on overflow.
        included.push(`<${section.tag}>\n${sectionContent}\n</${section.tag}>`);
        totalSize += sectionSize;
      }
      // Skip other sections that don't fit
      continue;
    }

    included.push(`<${section.tag}>\n${sectionContent}\n</${section.tag}>`);
    totalSize += sectionSize;
  }

  if (included.length === 0) return '';

  return `<assistant-workspace>\n${included.join('\n\n')}\n</assistant-workspace>`;
}

// ==========================================
// State Management
// ==========================================

export function loadState(dir: string): AssistantWorkspaceState {
  try {
    const statePath = path.join(dir, STATE_DIR, STATE_FILE);
    const raw = fs.readFileSync(statePath, 'utf-8');
    const state = JSON.parse(raw) as AssistantWorkspaceState;

    // Auto-migrate on load
    let migrated = false;
    if (state.schemaVersion < 2) {
      migrateStateV1ToV2(dir);
      migrated = true;
    }
    if (state.schemaVersion < 3) {
      migrateStateV2ToV3(dir);
      migrated = true;
    }
    if (state.schemaVersion < 4) {
      migrateStateV3ToV4(dir);
      migrated = true;
    }
    if (state.schemaVersion < 5) {
      migrateStateV4ToV5(dir);
      migrated = true;
    }
    if (migrated) {
      return loadState(dir); // Reload after migration
    }

    return state;
  } catch {
    return { ...DEFAULT_STATE };
  }
}

export function saveState(dir: string, state: AssistantWorkspaceState): void {
  const stateDir = assertSafeWorkspaceWriteTarget(path.join(dir, STATE_DIR), dir);
  if (!fs.existsSync(stateDir)) {
    fs.mkdirSync(stateDir, { recursive: true });
  }
  const statePath = assertSafeWorkspaceWriteTarget(path.join(stateDir, STATE_FILE), dir);
  const tmpPath = `${statePath}.tmp-${process.pid}-${cryptoRandomSuffix()}`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify(state, null, 2), 'utf-8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmpPath, statePath);

    // Persist the directory entry where the platform supports directory fsync.
    // Windows commonly rejects opening directories; rename is still atomic
    // there, so this final durability flush is deliberately best-effort.
    try {
      const dirFd = fs.openSync(stateDir, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* platform does not support directory fsync */ }
  } catch (error) {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
    try { fs.unlinkSync(tmpPath); } catch { /* nothing to clean */ }
    throw error;
  }
}

function cryptoRandomSuffix(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function shouldRunHeartbeat(
  state: AssistantWorkspaceState,
  heartbeatConfig?: { activeHours?: { start?: string; end?: string } },
  now?: Date,
): boolean {
  if (state.heartbeatEnabled !== true) return false;

  const d = now ?? new Date();
  const localToday = getLocalDateString(d);
  const lastDate = state.lastHeartbeatDate ?? state.lastCheckInDate;
  if (lastDate === localToday) return false;

  // Compat: before schema v3, dates were stored as UTC
  const utcToday = d.toISOString().slice(0, 10);
  if (lastDate === utcToday) return false;

  if (heartbeatConfig?.activeHours) {
    if (!isWithinActiveHours(heartbeatConfig.activeHours)) return false;
  }

  return true;
}

// ==========================================
// Directory Docs (legacy — kept for backward compatibility)
// ==========================================

export function generateDirectoryDocs(dir: string): string[] {
  const generated: string[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return generated;
  }

  const subdirs = entries.filter(e => e.isDirectory() && !e.name.startsWith('.'));

  for (const subdir of subdirs) {
    const subdirPath = path.join(dir, subdir.name);
    let subEntries: fs.Dirent[];
    try {
      subEntries = fs.readdirSync(subdirPath, { withFileTypes: true });
    } catch {
      continue;
    }

    const fileList = subEntries
      .map(e => `- ${e.name}${e.isDirectory() ? '/' : ''}`)
      .sort()
      .join('\n');

    const startMarker = '<!-- AI_GENERATED_START -->';
    const endMarker = '<!-- AI_GENERATED_END -->';
    const generatedBlock = `${startMarker}\n# ${subdir.name}\n\n${fileList}\n${endMarker}`;

    const readmePath = path.join(subdirPath, 'README.ai.md');
    writeAiDoc(readmePath, generatedBlock, startMarker, endMarker, dir);
    generated.push(readmePath);

    // Generate PATH.ai.md containing full path index
    const pathContent = `${startMarker}\n# ${subdir.name} — Path Index\n\nBase: \`${subdirPath}\`\n\n${subEntries.map(e => `- \`${path.join(subdirPath, e.name)}${e.isDirectory() ? '/' : ''}\``).sort().join('\n')}\n${endMarker}`;
    const pathFilePath = path.join(subdirPath, 'PATH.ai.md');
    writeAiDoc(pathFilePath, pathContent, startMarker, endMarker, dir);
    generated.push(pathFilePath);
  }

  return generated;
}
