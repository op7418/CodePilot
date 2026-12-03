import { execFileSync, execFile } from 'child_process';
import fs from 'fs';
import { promisify } from 'util';
import os from 'os';
import path from 'path';

const execFileAsync = promisify(execFile);

export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';

export interface RuntimeArchitectureInfo {
  platform: NodeJS.Platform;
  processArch: string;
  hostArch: string;
  runningUnderRosetta: boolean;
}

/**
 * Whether the given binary path requires shell execution.
 * On Windows, .cmd/.bat files cannot be executed directly by execFileSync.
 */
function needsShell(binPath: string): boolean {
  return isWindows && /\.(cmd|bat)$/i.test(binPath);
}

function readSysctlValue(name: string): string | null {
  try {
    return execFileSync('/usr/sbin/sysctl', ['-in', name], {
      encoding: 'utf-8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

export function getRuntimeArchitectureInfo(): RuntimeArchitectureInfo {
  const processArch = process.arch;
  let hostArch = processArch;
  let runningUnderRosetta = false;

  if (isMac) {
    const armCapable = readSysctlValue('hw.optional.arm64');
    if (armCapable === '1') {
      hostArch = 'arm64';
    }

    runningUnderRosetta = readSysctlValue('sysctl.proc_translated') === '1';
  }

  return {
    platform: process.platform,
    processArch,
    hostArch,
    runningUnderRosetta,
  };
}

/**
 * Extra PATH directories to search for Claude CLI and other tools.
 */
export function getExtraPathDirs(): string[] {
  const home = os.homedir();
  if (isWindows) {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'npm'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.nvm', 'current', 'bin'),
    ];
  }
  return [
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'bin'),
    path.join(home, '.bun', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.nvm', 'current', 'bin'),
  ];
}

/**
 * Classify a Claude CLI binary path by installation method.
 */
export type ClaudeInstallType = 'native' | 'homebrew' | 'npm' | 'bun' | 'winget' | 'unknown';

export function classifyClaudePath(binPath: string): ClaudeInstallType {
  const home = os.homedir();
  const normalized = binPath.replace(/\\/g, '/');
  // Native installer: ~/.local/bin/claude or ~/.claude/bin/claude
  if (normalized.includes('/.local/bin/')) return 'native';
  if (normalized.includes('/.claude/bin/')) return 'native';
  // Bun: ~/.bun/bin/claude
  if (normalized.includes('/.bun/bin/') || normalized.includes('/.bun/install/')) return 'bun';
  // Homebrew: /opt/homebrew/bin or /usr/local/Cellar or homebrew in path
  if (normalized.includes('/homebrew/') || normalized.includes('/Cellar/')) return 'homebrew';
  // npm: npm-global, .npm, AppData/npm
  if (normalized.includes('/npm') || normalized.includes('npm-global')) return 'npm';
  if (normalized === '/usr/local/bin/claude') {
    // /usr/local/bin could be npm or homebrew — check symlink target
    try {
      const real = fs.realpathSync.native(binPath);
      if (real.includes('node_modules')) return 'npm';
      if (real.includes('homebrew') || real.includes('Cellar')) return 'homebrew';
      if (real.includes('.bun')) return 'bun';
    } catch { /* ignore */ }
    return 'unknown';
  }
  if (isWindows) {
    const appData = (process.env.APPDATA || '').replace(/\\/g, '/');
    const localAppData = (process.env.LOCALAPPDATA || '').replace(/\\/g, '/');
    if (appData && normalized.startsWith(appData + '/npm')) return 'npm';
    if (localAppData && normalized.startsWith(localAppData + '/npm')) return 'npm';
    if (normalized.includes(home.replace(/\\/g, '/') + '/.local/bin')) return 'native';
  }
  return 'unknown';
}

/**
 * Claude CLI candidate installation paths.
 * Priority: native install > homebrew > npm (deprecated).
 */
export function getClaudeCandidatePaths(): string[] {
  const home = os.homedir();
  if (isWindows) {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const exts = ['.cmd', '.exe', '.bat', ''];
    // Native first, then bun, volta, then npm paths
    const baseDirs = [
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(localAppData, 'Volta', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'npm'),
      path.join(home, '.npm-global', 'bin'),
    ];
    const candidates: string[] = [];
    for (const dir of baseDirs) {
      for (const ext of exts) {
        candidates.push(path.join(dir, 'claude' + ext));
      }
    }
    return candidates;
  }
  // macOS/Linux: native first, then bun, then homebrew, then npm paths
  return [
    path.join(home, '.local', 'bin', 'claude'),      // native installer
    path.join(home, '.claude', 'bin', 'claude'),      // native alt
    path.join(home, '.bun', 'bin', 'claude'),         // bun global
    '/opt/homebrew/bin/claude',                        // homebrew (Apple Silicon)
    '/usr/local/bin/claude',                           // homebrew (Intel) or npm global
    path.join(home, '.npm-global', 'bin', 'claude'),  // npm custom prefix
  ];
}

export interface ClaudeInstallInfo {
  path: string;
  version: string | null;
  type: ClaudeInstallType;
}

/**
 * Pure-Node Windows PATH scanner that avoids spawning `where.exe` (which emits
 * OEM CP936/GBK on Chinese Windows and corrupts non-ASCII usernames when
 * decoded as UTF-8 — #691).
 *
 * Security invariants:
 * - Skips empty entries and relative paths (only `path.win32.isAbsolute(dir)`
 *   is accepted), preventing CWD binary hijacking.
 * - Callers running `--version` on returned `.cmd`/`.bat` files MUST pass only
 *   hardcoded constant argv arrays (never user/model input — BatBadBut guard).
 */
export function findExecutablesInPathWindows(
  name: string,
  pathEnv: string,
  options?: {
    extensions?: readonly string[];
    existsSync?: (p: string) => boolean;
    statSync?: (p: string) => { isFile: () => boolean };
  },
): string[] {
  const extensions = options?.extensions ?? ['.exe', '.cmd', '.bat', ''];
  const checkExists = options?.existsSync ?? fs.existsSync;
  const checkStat = options?.statSync ?? fs.statSync;
  const trimmedName = name.trim();
  if (!trimmedName) return [];
  const hasExplicitExt = /\.(?:exe|cmd|bat|com|ps1)$/i.test(trimmedName);
  const extsToTry = hasExplicitExt ? [''] : extensions;

  const found: string[] = [];
  const seenLower = new Set<string>();

  for (const rawDir of pathEnv.split(';')) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    // Reject empty and relative PATH entries to prevent CWD shadowing.
    if (!dir || !path.win32.isAbsolute(dir)) continue;

    for (const ext of extsToTry) {
      const candidate = path.win32.join(dir, trimmedName + ext);
      const key = candidate.toLowerCase();
      if (seenLower.has(key)) continue;
      try {
        if (checkExists(candidate) && checkStat(candidate).isFile()) {
          seenLower.add(key);
          found.push(candidate);
        }
      } catch {
        // Permission denied or broken entry — skip
      }
    }
  }
  return found;
}

const NPM_CLAUDE_PKG_ROOT_RE = /^(.*[/\\]node_modules[/\\]@anthropic-ai[/\\]claude-code)(?:[/\\]|$)/i;

/**
 * Derive deduplication identity keys for a detected Claude CLI path (#623):
 * - canonical realPath
 * - npm package root (`.../node_modules/@anthropic-ai/claude-code`) so a
 *   wrapper script and its underlying package binary are counted once
 * - POSIX `dev:ino` inode pair so hard links resolve to one installation
 * - Windows same-dir basename key (stripped of `.exe`/`.cmd`/`.bat`)
 */
export function extractClaudeInstallIdentityKeys(
  candidatePath: string,
  realPath: string,
  options?: { isWin?: boolean; stat?: { dev: number; ino: number } | null },
): string[] {
  const isWin = options?.isWin ?? isWindows;
  const keys = new Set<string>([isWin ? realPath.toLowerCase() : realPath]);

  for (const p of [candidatePath, realPath]) {
    const m = p.match(NPM_CLAUDE_PKG_ROOT_RE);
    if (m?.[1]) {
      const pkgKey = `npm-pkg:${m[1].replace(/\\/g, '/').toLowerCase()}`;
      keys.add(pkgKey);
    }
  }

  if (isWin) {
    const winDirKey = path.join(
      path.dirname(realPath),
      path.basename(realPath).replace(/\.(exe|cmd|bat)$/i, ''),
    ).toLowerCase();
    keys.add(winDirKey);
  } else {
    let statInfo = options?.stat;
    if (statInfo === undefined) {
      try {
        const s = fs.statSync(realPath);
        statInfo = { dev: s.dev, ino: s.ino };
      } catch {
        statInfo = null;
      }
    }
    if (statInfo && statInfo.ino > 0) {
      keys.add(`ino:${statInfo.dev}:${statInfo.ino}`);
    }
  }

  return [...keys];
}

/**
 * Detect ALL Claude CLI installations on the system.
 * Used to warn about conflicts when multiple versions coexist.
 */
export function findAllClaudeBinaries(): ClaudeInstallInfo[] {
  const results: ClaudeInstallInfo[] = [];
  const seenKeys = new Set<string>();

  function tryAdd(p: string) {
    try {
      let realPath: string;
      try { realPath = fs.realpathSync.native(p); } catch { realPath = p; }

      let statInfo: { dev: number; ino: number } | null = null;
      if (!isWindows) {
        try {
          const st = fs.statSync(realPath);
          statInfo = { dev: st.dev, ino: st.ino };
        } catch { /* ignore */ }
      }

      const identityKeys = extractClaudeInstallIdentityKeys(p, realPath, {
        isWin: isWindows,
        stat: statInfo,
      });
      if (identityKeys.some((k) => seenKeys.has(k))) return;

      const out = execFileSync(p, ['--version'], {
        timeout: 3000,
        stdio: 'pipe',
        shell: needsShell(p),
        encoding: 'utf-8',
      });
      for (const k of identityKeys) seenKeys.add(k);
      results.push({ path: p, version: out.trim() || null, type: classifyClaudePath(p) });
    } catch {
      // not found at this path
    }
  }

  // Check all known candidate paths
  for (const p of getClaudeCandidatePaths()) {
    tryAdd(p);
  }

  // Also scan PATH (pure-Node on Windows to avoid GBK `where.exe` decoding — #691)
  if (isWindows) {
    for (const candidate of findExecutablesInPathWindows('claude', getExpandedPath())) {
      tryAdd(candidate);
    }
  } else {
    try {
      const result = execFileSync('/usr/bin/which', ['-a', 'claude'], {
        timeout: 3000,
        stdio: 'pipe',
        env: { ...process.env, PATH: getExpandedPath() },
        encoding: 'utf-8',
      });
      for (const line of result.trim().split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate) tryAdd(candidate);
      }
    } catch {
      // which failed
    }
  }

  return results;
}

/**
 * Build an expanded PATH string with extra directories, deduped and filtered.
 */
export function getExpandedPath(): string {
  const current = process.env.PATH || '';
  const parts = current.split(path.delimiter).filter(Boolean);
  const seen = new Set(parts);
  for (const p of getExtraPathDirs()) {
    if (p && !seen.has(p)) {
      parts.push(p);
      seen.add(p);
    }
  }
  return parts.join(path.delimiter);
}

// TTL cache for findClaudeBinary to avoid repeated filesystem probes.
// Only caches "found" results; "not found" is never cached so a fresh
// install is detected immediately on the next check.
let _cachedBinaryPath: string | undefined | null = null; // null = not cached
let _cachedBinaryTimestamp = 0;
const BINARY_CACHE_TTL = 60_000; // 60 seconds

/**
 * Invalidate all cached binary paths.
 * Must be called after a new installation so that subsequent SDK calls
 * pick up the freshly-installed binary instead of a stale npm/bun path.
 */
export function invalidateClaudePathCache(): void {
  _cachedBinaryPath = null;
  _cachedBinaryTimestamp = 0;
}

/**
 * Find and validate the Claude CLI binary.
 * Positive results are cached for 60s; negative results are never cached.
 */
export function findClaudeBinary(): string | undefined {
  const now = Date.now();
  if (_cachedBinaryPath !== null && now - _cachedBinaryTimestamp < BINARY_CACHE_TTL) {
    return _cachedBinaryPath;
  }

  const found = _findClaudeBinaryUncached();
  if (found) {
    _cachedBinaryPath = found;
    _cachedBinaryTimestamp = now;
  } else {
    // Don't cache "not found" — user may install CLI any moment
    _cachedBinaryPath = null;
  }
  return found;
}

function _findClaudeBinaryUncached(): string | undefined {
  // Two-pass strategy:
  // Pass 1: file existence (cheap, won't timeout). If found, validate with --version.
  // Pass 2 (fallback): if --version times out (slow VPN / WSL2), still return the path
  //   so the SDK can try to spawn it — the user likely has a working binary, just slow.
  //
  // Bumped the timeout from 3s → 5s in 2026-04-15: the 3s threshold was tight
  // for users on slow filesystems (WSL2, network-mounted homes) and contributed
  // to "Claude Code native binary not found" Sentry events even though the
  // binary was actually present.
  const TIMEOUT_MS = 5000;
  const candidates = getClaudeCandidatePaths();

  // Pass 1: cheap fs.existsSync to find candidates that actually exist on disk
  const existing: string[] = [];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) existing.push(p);
    } catch { /* permission denied — skip */ }
  }

  // Validate each existing candidate. Return the first that responds to --version.
  // If a candidate exists but --version times out, remember it as a fallback.
  let timedOutFallback: string | undefined;
  for (const p of existing) {
    try {
      execFileSync(p, ['--version'], {
        timeout: TIMEOUT_MS,
        stdio: 'pipe',
        shell: needsShell(p),
      });
      return p;
    } catch (err) {
      // Distinguish "file doesn't behave like a CLI" from "validation timed out".
      // Spawn timeout in execFileSync surfaces as ETIMEDOUT or err.signal === 'SIGTERM'.
      const e = err as { code?: string; signal?: string };
      if ((e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM') && !timedOutFallback) {
        timedOutFallback = p;
      }
      // Otherwise keep trying other candidates.
    }
  }

  // Fallback: scan PATH natively on Windows (avoids GBK/CP936 encoding corruption in `where.exe`
  // when user profiles contain non-ASCII characters — #691) or use `which` on Unix.
  try {
    let lines: string[] = [];
    if (isWindows) {
      lines = findExecutablesInPathWindows('claude', getExpandedPath());
    } else {
      const result = execFileSync('/usr/bin/which', ['claude'], {
        timeout: TIMEOUT_MS,
        stdio: 'pipe',
        env: { ...process.env, PATH: getExpandedPath() },
      });
      lines = result.toString().trim().split(/\r?\n/);
    }
    for (const line of lines) {
      const candidate = line.trim();
      if (!candidate) continue;
      try {
        execFileSync(candidate, ['--version'], {
          timeout: TIMEOUT_MS,
          stdio: 'pipe',
          shell: needsShell(candidate),
        });
        return candidate;
      } catch {
        continue;
      }
    }
  } catch {
    // not found
  }

  // Last resort: a candidate exists on disk but timed out validating. Return
  // it anyway — the SDK gets a real path to try, instead of silently falling
  // back to its own hardcoded default which generates the most-useless
  // "Claude Code native binary not found at <some path>" Sentry error.
  return timedOutFallback;
}

/**
 * Execute claude --version and return the version string.
 * Handles .cmd shell execution on Windows.
 */
export async function getClaudeVersion(claudePath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(claudePath, ['--version'], {
      timeout: 5000,
      env: { ...process.env, PATH: getExpandedPath() },
      shell: needsShell(claudePath),
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Detect if Claude Code was installed via WinGet on Windows.
 * WinGet installs to the same path as native (~/.local/bin/), so path-based
 * classification can't distinguish them. This checks WinGet's package list.
 * Result is cached for the process lifetime.
 */
let _wingetDetectionResult: boolean | null = null;

export async function isWingetInstall(): Promise<boolean> {
  if (!isWindows) return false;
  if (_wingetDetectionResult !== null) return _wingetDetectionResult;
  try {
    const { stdout } = await execFileAsync('winget', ['list', 'Anthropic.ClaudeCode', '--accept-source-agreements'], {
      timeout: 5000,
      shell: true,
      env: { ...process.env, PATH: getExpandedPath() },
    });
    _wingetDetectionResult = stdout.includes('Anthropic.ClaudeCode');
  } catch {
    _wingetDetectionResult = false;
  }
  return _wingetDetectionResult;
}

/** Invalidate winget detection cache (e.g. after upgrade) */
export function invalidateWingetCache(): void {
  _wingetDetectionResult = null;
}

// ── #28: platform shell dialect ─────────────────────────────────────
// The Agent (any Runtime) generates / shows shell commands. On Windows the
// model defaults to bash/POSIX (export, rm -rf, /tmp, mkdir -p) which the
// user can't run in PowerShell. Inject a shell-dialect hint into the system
// prompt so commands match the platform shell. Pure + override-able so it's
// unit-testable without a real Windows host.

export type PlatformShell = 'powershell' | 'bash' | 'zsh';

/**
 * Whether the user EXPLICITLY opted into the bash dialect on Windows.
 *
 * #28 (Codex review 2026-05-29): keying off "is Git Bash installed" is the
 * wrong signal — Git for Windows is near-universal among devs, but most of
 * them paste commands into PowerShell, not bash. So we do NOT probe install
 * paths. The only reliable signal that the user actually runs bash is them
 * having set `CLAUDE_CODE_GIT_BASH_PATH` (the same var ClaudeCode's SDK uses).
 * Absent that, Windows defaults to PowerShell. WSL reports platform='linux'
 * (handled by the linux branch below), so it's not a win32 concern.
 */
function windowsBashOptIn(): boolean {
  return !!process.env.CLAUDE_CODE_GIT_BASH_PATH;
}

/**
 * Resolve the shell the Agent should target for generated commands.
 * - win32: **PowerShell by default**; bash ONLY when the user opted in via
 *   CLAUDE_CODE_GIT_BASH_PATH (a mere Git-for-Windows install does NOT flip it).
 * - darwin: zsh (default) unless $SHELL says bash.
 * - linux/other (incl. WSL): bash.
 * `opts` overrides are for unit tests (process.platform is read-only).
 */
export function getPlatformShell(opts?: {
  platform?: NodeJS.Platform;
  bashOptIn?: boolean;
  shellEnv?: string;
}): PlatformShell {
  const platform = opts?.platform ?? process.platform;
  if (platform === 'win32') {
    const bash = opts?.bashOptIn ?? windowsBashOptIn();
    return bash ? 'bash' : 'powershell';
  }
  if (platform === 'darwin') {
    const sh = (opts?.shellEnv ?? process.env.SHELL ?? '').toLowerCase();
    return sh.includes('bash') ? 'bash' : 'zsh';
  }
  return 'bash';
}

/**
 * System-prompt hint telling the model which shell dialect to emit.
 * **Empty string off Windows-PowerShell** — so callers can inject it
 * unconditionally and it's a no-op on macOS / Linux / Windows-with-explicit-
 * bash-opt-in (zero hot-path change there). Only Windows defaulting to
 * PowerShell gets the guidance (the #28 fix surface).
 */
export function platformCommandGuidance(opts?: {
  platform?: NodeJS.Platform;
  bashOptIn?: boolean;
  shellEnv?: string;
}): string {
  if (getPlatformShell(opts) !== 'powershell') return '';
  return [
    '- Shell dialect: this machine is Windows and the target shell is PowerShell.',
    '  Any command you run OR show the user must be PowerShell / Windows-compatible — NOT bash-only.',
    '  Avoid: `rm -rf`, `export VAR=...`, `source`, `/tmp`, `mkdir -p`, `&&`-only chaining, `$VAR`.',
    '  Use instead: `Remove-Item -Recurse -Force`, `$env:VAR = "..."`, `New-Item -ItemType Directory -Force`,',
    '  `$env:TEMP`, `;` or separate lines, `$env:VAR`. (Omitted only when explicit bash opt-in via CLAUDE_CODE_GIT_BASH_PATH is configured.)',
  ].join('\n');
}

/**
 * Find Git Bash (bash.exe) on Windows.
 * Returns the path to bash.exe or null if not found.
 */
export function findGitBash(): string | null {
  // 1. Check user-specified environment variable
  const envPath = process.env.CLAUDE_CODE_GIT_BASH_PATH;
  if (envPath && fs.existsSync(envPath)) {
    return envPath;
  }

  // 2. Check common installation paths
  const commonPaths = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
  ];
  for (const p of commonPaths) {
    if (fs.existsSync(p)) {
      return p;
    }
  }

  // 3. Try to locate git.exe via pure-Node PATH scan (avoids GBK `where git` — #691)
  for (const gitExe of findExecutablesInPathWindows('git', getExpandedPath())) {
    // git.exe is typically at <GitDir>\cmd\git.exe or <GitDir>\bin\git.exe
    const gitDir = path.dirname(path.dirname(gitExe));
    const bashPath = path.join(gitDir, 'bin', 'bash.exe');
    if (fs.existsSync(bashPath)) {
      return bashPath;
    }
  }

  return null;
}
