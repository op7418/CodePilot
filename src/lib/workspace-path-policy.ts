import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isPathSafe, isRootPath } from './files';

const execFileAsync = promisify(execFile);

function normalizeForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(
  target: string,
  base: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normBase = normalizeForCompare(base, platform);
  const normTarget = normalizeForCompare(target, platform);
  const sep = platform === 'win32' ? '\\' : path.sep;
  return normTarget === normBase || normTarget.startsWith(normBase.endsWith(sep) ? normBase : normBase + sep);
}

/**
 * Resolve the canonical realpath for a path that may not exist yet by walking
 * up to its nearest existing ancestor and re-joining remaining segments.
 */
export function resolveCanonicalPathSync(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realAncestor = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(realAncestor, ...tail) : realAncestor;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

function getBlockedWorkspaceRoots(
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const sensitiveHomeDirs = [
    path.join(homeDir, '.ssh'),
    path.join(homeDir, '.gnupg'),
    path.join(homeDir, '.aws'),
    path.join(homeDir, '.claude'),
    path.join(homeDir, '.config', 'gcloud'),
  ];

  if (platform === 'win32') {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      systemRoot,
      programFiles,
      programFilesX86,
      ...sensitiveHomeDirs,
    ];
  }

  return [
    '/etc',
    '/private/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/System',
    '/Library',
    ...sensitiveHomeDirs,
  ];
}

export function validateSafeWorkspacePath(
  workspacePath: string,
  options: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  } = {},
): { ok: true; canonicalPath: string } | { ok: false; error: string } {
  const trimmed = workspacePath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, error: 'Invalid workspace path.' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: 'Workspace path must be an absolute path.' };
  }

  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const resolved = path.resolve(trimmed);
  const canonical = resolveCanonicalPathSync(resolved);

  if (isRootPath(resolved) || isRootPath(canonical)) {
    return { ok: false, error: 'Refusing to use filesystem root as workspace.' };
  }

  // Also reject setting the entire home directory itself as the assistant workspace root.
  if (normalizeForCompare(canonical, platform) === normalizeForCompare(resolveCanonicalPathSync(homeDir), platform)) {
    return { ok: false, error: 'Refusing to use the home directory root as workspace.' };
  }

  const blocked = getBlockedWorkspaceRoots(homeDir, platform, env);
  for (const blockedRoot of blocked) {
    const canonicalBlocked = resolveCanonicalPathSync(blockedRoot);
    if (
      isSameOrInside(resolved, blockedRoot, platform)
      || isSameOrInside(canonical, canonicalBlocked, platform)
    ) {
      return { ok: false, error: 'Refusing to use a protected system or credential directory as workspace.' };
    }
  }

  return { ok: true, canonicalPath: canonical };
}

/**
 * Determine whether a canonical binary path sits inside a trusted system or
 * user CLI installation prefix, so `POST /api/cli-tools/custom` only auto-runs
 * `--version` on binaries from known tool install locations (`#669`).
 */
export function isTrustedCliBinaryPath(
  realBinPath: string,
  options: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  const prefixes = new Set<string>();
  const pathEnv = env.PATH || env.Path || '';
  const delimiter = platform === 'win32' ? ';' : ':';
  for (const entry of pathEnv.split(delimiter)) {
    const cleaned = entry.trim().replace(/^"+|"+$/g, '');
    if (cleaned && path.isAbsolute(cleaned)) {
      prefixes.add(cleaned);
    }
  }

  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    prefixes.add(path.join(appData, 'npm'));
    prefixes.add(path.join(localAppData, 'npm'));
    prefixes.add(path.join(localAppData, 'Volta', 'bin'));
    prefixes.add(path.join(homeDir, '.volta', 'bin'));
    prefixes.add(path.join(homeDir, '.local', 'bin'));
    prefixes.add(path.join(homeDir, '.cargo', 'bin'));
    prefixes.add(path.join(homeDir, '.bun', 'bin'));
    prefixes.add(path.join(homeDir, 'scoop', 'shims'));
  } else {
    prefixes.add('/usr/local/bin');
    prefixes.add('/opt/homebrew/bin');
    prefixes.add('/opt/homebrew/Cellar');
    prefixes.add('/usr/bin');
    prefixes.add('/bin');
    prefixes.add(path.join(homeDir, '.local', 'bin'));
    prefixes.add(path.join(homeDir, '.cargo', 'bin'));
    prefixes.add(path.join(homeDir, '.volta', 'bin'));
    prefixes.add(path.join(homeDir, '.bun', 'bin'));
    prefixes.add(path.join(homeDir, '.nvm'));
    prefixes.add(path.join(homeDir, '.npm-global', 'bin'));
  }

  const canonicalBin = resolveCanonicalPathSync(realBinPath);
  for (const prefix of prefixes) {
    if (isPathSafe(prefix, realBinPath) || isSameOrInside(canonicalBin, resolveCanonicalPathSync(prefix), platform)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve a custom CLI binary path to its canonical regular-file target ONLY
 * when it resides inside a trusted CLI installation prefix (#669). Returns
 * `null` for missing, non-file, or untrusted binaries so callers (`describe`,
 * `custom`, `codepilot_cli_tools_add`) never execute untrusted paths.
 */
export async function resolveTrustedCustomCliBinary(
  binPath: string,
): Promise<string | null> {
  try {
    const realBinPath = await fs.promises.realpath(binPath);
    const st = await fs.promises.stat(realBinPath);
    if (!st.isFile() || !isTrustedCliBinaryPath(realBinPath)) {
      return null;
    }
    return realBinPath;
  } catch {
    return null;
  }
}

/**
 * Probe `--version` on a custom CLI binary ONLY if its canonical path sits
 * inside a trusted CLI installation prefix (#669). Untrusted binaries are
 * never executed and return `null`.
 */
export async function probeTrustedCustomCliVersion(
  binPath: string,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const trustedBin = await resolveTrustedCustomCliBinary(binPath);
  if (!trustedBin) return null;
  try {
    const { stdout, stderr } = await execFileAsync(trustedBin, ['--version'], {
      timeout: 5000,
      ...(env ? { env } : {}),
      shell: false,
    });
    const text = (stdout || stderr).trim();
    const match = text.split('\n')[0]?.match(/(\d+\.\d+[\w.-]*)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}
