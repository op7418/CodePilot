/**
 * Binary discovery and launch helper for the user-installed `agy` CLI.
 *
 * Compliance boundaries:
 *   - Only discovers an existing, unmodified `agy` binary on the user's PATH
 *     (via `getExpandedPath()`), or an explicit `ANTIGRAVITY_BIN` override.
 *   - Never downloads, installs, bundles, or modifies `agy`.
 *   - Never touches user profile directories or credential stores.
 *   - `ANTIGRAVITY_DISABLED=1` hard-disables discovery so unit tests never
 *     spawn a real `agy` process.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import { getExpandedPath } from '../platform';
import { ANTIGRAVITY_ALLOWED_ARGS } from './args';

export interface AntigravityLaunchSpec {
  readonly command: string;
  readonly args: string[];
  readonly windowsVerbatimArguments?: boolean;
}

export interface AntigravityDiscoveryOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly pathValue?: string;
  readonly exists?: (candidatePath: string) => boolean;
}

function defaultIsRegularFile(candidatePath: string): boolean {
  try {
    return existsSync(candidatePath) && statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function quoteWinArg(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`;
}

/**
 * Wrap Windows `.cmd`/`.bat` shims via `cmd.exe /d /s /c`; POSIX binaries and
 * Windows `.exe` executables spawn directly with `shell: false`.
 */
export function buildAntigravityLaunch(
  binaryPath: string,
  agyArgs: readonly string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string = process.env.ComSpec || 'cmd.exe',
): AntigravityLaunchSpec {
  const lower = binaryPath.toLowerCase();
  const isWindowsShim = platform === 'win32' && (lower.endsWith('.cmd') || lower.endsWith('.bat'));
  if (!isWindowsShim) {
    return { command: binaryPath, args: [...agyArgs] };
  }
  const commandLine = [binaryPath, ...agyArgs].map(quoteWinArg).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    windowsVerbatimArguments: true,
  };
}

function readWindowsLocalAppData(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const direct = env.LOCALAPPDATA?.trim();
  if (direct) return direct;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === 'localappdata' && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/**
 * Cheap existence-only scan of `getExpandedPath()` for `agy` candidates, plus
 * the official Windows `install.ps1` default `%LOCALAPPDATA%\agy\bin\agy.exe`
 * fallback (checked AFTER PATH so user PATH entries always take precedence).
 * Does not spawn any subprocess.
 */
export function collectAntigravityCandidatePaths(
  options: AntigravityDiscoveryOptions = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathValue = options.pathValue ?? getExpandedPath();
  const exists = options.exists ?? defaultIsRegularFile;
  const pathJoin = platform === 'win32' ? win32Path.join : posixPath.join;
  const sep = platform === 'win32' ? ';' : ':';
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];

  const candidates: string[] = [];
  const seen = new Set<string>();

  const consider = (candidate: string) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return;
    if (exists(candidate)) {
      seen.add(key);
      candidates.push(candidate);
    }
  };

  for (const dir of pathValue.split(sep).filter(Boolean)) {
    for (const ext of exts) {
      consider(pathJoin(dir, `agy${ext}`));
    }
  }

  // Official Windows installer (`install.ps1`) places native `agy.exe` at
  // `%LOCALAPPDATA%\agy\bin\agy.exe`; check after PATH so PATH still wins.
  if (platform === 'win32') {
    const localAppData = readWindowsLocalAppData(env);
    if (localAppData) {
      consider(win32Path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    }
  }

  return candidates;
}

export function fingerprintAntigravityCandidates(candidatePaths: readonly string[]): string {
  return JSON.stringify(candidatePaths);
}

let resolvedBinaryCache: { fingerprint: string; value: string | null } | null = null;
let versionProbeCache: { binary: string; value: string | null } | null = null;

export function resetAntigravityBinaryCacheForTests(): void {
  resolvedBinaryCache = null;
  versionProbeCache = null;
}

/**
 * Locate the user's `agy` binary. Returns `null` when disabled or not found.
 *
 * Priority:
 *   1. `ANTIGRAVITY_DISABLED=1` → always `null` (beats `ANTIGRAVITY_BIN`).
 *   2. `ANTIGRAVITY_BIN` → explicit override when the target file exists.
 *   3. First existing `agy` candidate on `getExpandedPath()`.
 */
export function findAntigravityBinary(
  options: AntigravityDiscoveryOptions = {},
): string | null {
  const env = options.env ?? process.env;
  if (env.ANTIGRAVITY_DISABLED === '1') return null;

  const exists = options.exists ?? defaultIsRegularFile;
  const fromEnv = env.ANTIGRAVITY_BIN?.trim();
  const explicitCandidate = fromEnv && exists(fromEnv) ? fromEnv : null;
  const useCache =
    options.env === undefined
    && options.platform === undefined
    && options.pathValue === undefined
    && options.exists === undefined;

  const candidatePaths = explicitCandidate
    ? [explicitCandidate]
    : collectAntigravityCandidatePaths(options);

  const fingerprint =
    fingerprintAntigravityCandidates(candidatePaths)
    + (explicitCandidate ? ':ANTIGRAVITY_BIN' : ':PATH');

  if (useCache && resolvedBinaryCache?.fingerprint === fingerprint) {
    return resolvedBinaryCache.value;
  }

  const selected = candidatePaths[0] ?? null;
  if (useCache) {
    if (resolvedBinaryCache?.value !== selected) {
      versionProbeCache = null;
    }
    resolvedBinaryCache = { fingerprint, value: selected };
  }
  return selected;
}

/**
 * Best-effort `agy --version` probe. Returns `null` when disabled or on failure.
 * Uses `ANTIGRAVITY_ALLOWED_ARGS.version` exclusively.
 */
export function probeAntigravityVersion(
  binaryPath: string,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly platform?: NodeJS.Platform;
    readonly timeoutMs?: number;
  } = {},
): string | null {
  const env = options.env ?? process.env;
  if (env.ANTIGRAVITY_DISABLED === '1') return null;

  const useCache = options.env === undefined && options.platform === undefined;
  if (useCache && versionProbeCache?.binary === binaryPath) {
    return versionProbeCache.value;
  }

  let version: string | null = null;
  try {
    const launch = buildAntigravityLaunch(
      binaryPath,
      ANTIGRAVITY_ALLOWED_ARGS.version,
      options.platform ?? process.platform,
    );
    const res = spawnSync(launch.command, launch.args, {
      timeout: options.timeoutMs ?? 2500,
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    });
    if (!res.error && res.status === 0) {
      version = (res.stdout ?? '').trim() || null;
    }
  } catch {
    version = null;
  }

  if (useCache) {
    versionProbeCache = { binary: binaryPath, value: version };
  }
  return version;
}
