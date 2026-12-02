/**
 * Antigravity `agy acp` dual-process manager.
 *
 * Process model:
 *   - On-demand startup; at most TWO `agy acp` processes live at once:
 *       1. `plain`            → spawned with `ANTIGRAVITY_ALLOWED_ARGS.acpPlain`
 *       2. `skip_permissions` → spawned with `ANTIGRAVITY_ALLOWED_ARGS.acpSkipPermissions`
 *          (dedicated to Full Access / Turbo sessions because the flag is
 *           process-scoped, not per-session).
 *   - Each profile supports multiple concurrent ACP sessions in one process.
 *   - Before spawning, passes the Electron recovery safe-mode gate.
 *     (CLI maintenance lease is intentionally NOT applied because CodePilot
 *     never updates or modifies `agy`; see `CliMaintenance.md` and plan Phase 1.)
 *   - Registers spawned children with the Electron utility descendant registry
 *     (`role: 'antigravity-acp'`, `descendantsVerifiable: false`).
 *   - After `idleTimeoutMs` with no active turns or pending RPCs, closes stdin
 *     so `agy acp` exits cleanly on its own.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { getExpandedPath } from '../platform';
import {
  buildProxySafeEnvironment,
  type ProxyProcessEnvironment,
} from '../process-proxy-env';
import {
  SERVER_LIFECYCLE_CHANNEL,
  SERVER_LIFECYCLE_VERSION,
  type ServerDescendantLifecycleMessage,
} from '../server-lifecycle-contract';
import { isServerRecoverySafeMode } from '../server-recovery-safe-mode';
import {
  AntigravityAcpClient,
  AntigravityProtocolVersionError,
  type AntigravityAcpTransport,
} from './acp-client';
import {
  getAntigravityAcpArgs,
  type AntigravityProcessProfile,
} from './args';
import {
  buildAntigravityLaunch,
  findAntigravityBinary,
  probeAntigravityVersion,
  resetAntigravityBinaryCacheForTests,
} from './binary-discovery';
import {
  AntigravityBoundedNdjsonReader,
  AntigravityProtocolFrameTooLargeError,
  DEFAULT_ANTIGRAVITY_FRAME_LIMIT_BYTES,
} from './bounded-ndjson-reader';
import type { AcpInitializeResult, AntigravityAvailability } from './types';

export const DEFAULT_ANTIGRAVITY_IDLE_TIMEOUT_MS = 5 * 60_000;
const STDIN_CLOSE_GRACE_MS = 2_000;

type ElectronUtilityParentPort = {
  postMessage: (message: unknown) => void;
};

function postAntigravityDescendantLifecycle(
  action: ServerDescendantLifecycleMessage['action'],
  pid: number,
  startIdentity: string,
  executableBasename: string,
): void {
  const generation = Number.parseInt(process.env.CODEPILOT_SERVER_GENERATION ?? '', 10);
  const parentPort = (process as NodeJS.Process & { parentPort?: ElectronUtilityParentPort }).parentPort;
  if (!Number.isSafeInteger(generation) || generation <= 0 || !parentPort) return;
  const message: ServerDescendantLifecycleMessage = {
    channel: SERVER_LIFECYCLE_CHANNEL,
    version: SERVER_LIFECYCLE_VERSION,
    generation,
    action,
    role: 'antigravity-acp',
    pid,
    startIdentity,
    executableBasename,
    // `agy acp` may launch user-configured MCP servers or tool subprocesses
    // that CodePilot cannot enumerate across platforms.
    descendantsVerifiable: false,
  };
  try {
    parentPort.postMessage(message);
  } catch {
    /* not running inside an Electron utility process */
  }
}

/**
 * Wrap a spawned `agy acp` child process in `AntigravityAcpTransport`.
 *
 * Uses `AntigravityBoundedNdjsonReader` with a 32 MiB hard frame cap and closes
 * stdin gently on `close()` so `agy acp` exits cleanly with code 0.
 */
export function makeAntigravityStdioTransport(
  proc: ChildProcessWithoutNullStreams,
  frameLimitBytes = DEFAULT_ANTIGRAVITY_FRAME_LIMIT_BYTES,
): AntigravityAcpTransport {
  const stdoutReader = new AntigravityBoundedNdjsonReader(frameLimitBytes);
  let reportedFrameHighWater = 0;
  let messageHandler: ((line: string) => void) | null = null;
  const closeHandlers = new Set<(reason?: Error) => void>();
  let closed = false;
  let closeReason: Error | undefined;

  function fireClose(reason?: Error): void {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const handler of [...closeHandlers]) {
      try { handler(reason); } catch { /* isolate subscriber errors */ }
    }
  }

  proc.once('exit', (code, signal) => {
    fireClose(new Error(`Antigravity ACP exited (code=${code} signal=${signal})`));
  });
  proc.on('error', (err) => {
    fireClose(err instanceof Error ? err : new Error(String(err)));
  });

  proc.stdout.on('data', (chunk: Buffer) => {
    if (closed) return;
    try {
      for (const frame of stdoutReader.push(chunk)) {
        const trimmed = frame.text.trim();
        if (trimmed && messageHandler) messageHandler(trimmed);
      }
      const highWater = Math.max(
        stdoutReader.currentFrameBytes,
        stdoutReader.completedFrameHighWaterBytes,
      );
      if (highWater >= 1024 * 1024 && highWater >= Math.max(1024 * 1024, reportedFrameHighWater * 2)) {
        reportedFrameHighWater = highWater;
        console.warn('[antigravity.acp] stdout frame high-water', { bytes: highWater });
      }
    } catch (error) {
      const reason = error instanceof AntigravityProtocolFrameTooLargeError
        ? error
        : new Error('Antigravity ACP stdout frame decode failed');
      console.warn('[antigravity.acp] closing oversized/invalid stdout frame', {
        code: error instanceof AntigravityProtocolFrameTooLargeError
          ? error.code
          : 'ANTIGRAVITY_PROTOCOL_FRAME_INVALID',
        bytes: error instanceof AntigravityProtocolFrameTooLargeError
          ? error.frameBytes
          : stdoutReader.currentFrameBytes,
        maxBytes: frameLimitBytes,
      });
      fireClose(reason);
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', () => {
    // Drain stderr so the child never blocks on a full pipe buffer, without
    // logging raw stderr lines that could carry user paths or frame content.
  });

  return {
    async send(message: string): Promise<void> {
      if (!proc.stdin.writable) {
        throw new Error('Antigravity ACP stdin closed');
      }
      const ok = proc.stdin.write(message + '\n', 'utf8');
      if (!ok) {
        await new Promise<void>((resolve) => proc.stdin.once('drain', resolve));
      }
    },
    onMessage(handler) {
      messageHandler = handler;
      return () => {
        if (messageHandler === handler) messageHandler = null;
      };
    },
    onClose(handler) {
      if (closed) {
        handler(closeReason);
        return () => { /* already closed */ };
      }
      closeHandlers.add(handler);
      return () => closeHandlers.delete(handler);
    },
    async close() {
      messageHandler = null;
      stdoutReader.reset();
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      if (!proc.killed) {
        // Gentle shutdown: closing stdin lets `agy acp` exit with code 0.
        try { proc.stdin.end(); } catch { /* ignore */ }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try { proc.kill('SIGTERM'); } catch { /* ignore */ }
            resolve();
          }, STDIN_CLOSE_GRACE_MS);
          timer.unref?.();
          proc.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

export interface ManagedAntigravityProcess {
  readonly profile: AntigravityProcessProfile;
  readonly client: AntigravityAcpClient;
  readonly transport: AntigravityAcpTransport;
  readonly binary: string;
  readonly initializeResult: AcpInitializeResult;
  readonly generation: number;
}

export interface AntigravityProcessSpawnRequest {
  readonly binary: string;
  readonly args: readonly string[];
  readonly profile: AntigravityProcessProfile;
}

export interface AntigravityProcessManagerOptions {
  /** Idle duration before closing stdin so `agy acp` exits cleanly. Default 5 min. */
  idleTimeoutMs?: number;
  /** RPC timeout for control requests (`initialize`, `session/new`, etc.). Default 30s. */
  requestTimeoutMs?: number;
  /** Injectable binary resolver (defaults to `findAntigravityBinary`). */
  findBinary?: () => string | null;
  /** Injectable version probe (defaults to `probeAntigravityVersion`). */
  probeVersion?: (binary: string) => string | null;
  /** Injectable recovery safe-mode check (defaults to `isServerRecoverySafeMode`). */
  isSafeMode?: () => boolean;
  /** Injectable transport factory for deterministic unit tests (no real spawn). */
  createTransport?: (req: AntigravityProcessSpawnRequest) => AntigravityAcpTransport;
  /** Injectable CodePilot version reader. */
  readClientVersion?: () => Promise<string>;
}

interface ProfileSlot {
  readonly generation: number;
  promise: Promise<ManagedAntigravityProcess>;
  resolved: ManagedAntigravityProcess | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface ReadCodePilotVersionOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly searchDirs?: readonly string[];
}

function isRealVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed !== '0.0.0';
}

/**
 * Resolve the real CodePilot version for ACP `clientInfo.version`.
 *
 * Resolution order:
 *   1. `process.env.NEXT_PUBLIC_APP_VERSION` — read as a static property
 *      expression (not via a dynamic `env` alias) so Next.js inlines the build-time
 *      version from `package.json` in dev and packaged standalone bundles.
 *   2. Walking upward from `__dirname` and `process.cwd()` (the standalone root
 *      in packaged Electron) for `package.json` with `name === 'codepilot'`.
 *
 * Fails closed instead of substituting a synthetic `0.0.0` (compliance #3).
 */
export async function readCodePilotVersion(
  options: ReadCodePilotVersionOptions = {},
): Promise<string> {
  const inlinedAppVersion = options.env !== undefined
    ? options.env.NEXT_PUBLIC_APP_VERSION
    : process.env.NEXT_PUBLIC_APP_VERSION;
  if (isRealVersion(inlinedAppVersion)) {
    return inlinedAppVersion.trim();
  }

  const startDirs = options.searchDirs ?? [__dirname, process.cwd()];
  const visited = new Set<string>();
  const fs = await import('node:fs/promises');

  for (const startDir of startDirs) {
    let dir = startDir;
    for (let depth = 0; depth < 10; depth += 1) {
      if (visited.has(dir)) break;
      visited.add(dir);
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        try {
          const pkg = JSON.parse(await fs.readFile(candidate, 'utf8'));
          if (pkg?.name === 'codepilot' && isRealVersion(pkg.version)) {
            return pkg.version.trim();
          }
        } catch {
          // keep walking upward
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  throw new Error(
    'Unable to determine real CodePilot version for Antigravity ACP clientInfo',
  );
}

/**
 * Build the `agy acp` child environment with expanded PATH and the same
 * proxy-safe normalization (outbound proxy preservation, Windows key casing,
 * loopback NO_PROXY) used across CodePilot child processes.
 */
export function buildAntigravityAcpEnv(
  source: ProxyProcessEnvironment = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return buildProxySafeEnvironment({
    baseEnv: source,
    overrides: {
      PATH: getExpandedPath(),
    },
    platform,
  }) as NodeJS.ProcessEnv;
}

function defaultSpawnTransport(req: AntigravityProcessSpawnRequest): AntigravityAcpTransport {
  const launch = buildAntigravityLaunch(req.binary, req.args);
  const lifecycleStartIdentity = randomUUID();
  const executableBasename = basename(req.binary);
  let registeredPid: number | null = null;

  const proc = spawn(launch.command, launch.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    env: buildAntigravityAcpEnv(process.env, process.platform),
  });

  proc.once('spawn', () => {
    registeredPid = proc.pid ?? null;
    if (registeredPid) {
      postAntigravityDescendantLifecycle(
        'register',
        registeredPid,
        lifecycleStartIdentity,
        executableBasename,
      );
    }
  });

  proc.once('exit', () => {
    if (registeredPid) {
      postAntigravityDescendantLifecycle(
        'unregister',
        registeredPid,
        lifecycleStartIdentity,
        executableBasename,
      );
      registeredPid = null;
    }
  });

  return makeAntigravityStdioTransport(proc);
}

export class AntigravityProcessManager {
  private readonly slots = new Map<AntigravityProcessProfile, ProfileSlot>();
  private nextGeneration = 0;
  private lastAvailability: AntigravityAvailability = { kind: 'unknown' };

  private readonly idleTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly findBinaryFn: () => string | null;
  private readonly probeVersionFn: (binary: string) => string | null;
  private readonly isSafeModeFn: () => boolean;
  private readonly createTransportFn: (req: AntigravityProcessSpawnRequest) => AntigravityAcpTransport;
  private readonly readClientVersionFn: () => Promise<string>;

  constructor(options: AntigravityProcessManagerOptions = {}) {
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_ANTIGRAVITY_IDLE_TIMEOUT_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.findBinaryFn = options.findBinary ?? (() => findAntigravityBinary());
    this.probeVersionFn = options.probeVersion ?? ((bin) => probeAntigravityVersion(bin));
    this.isSafeModeFn = options.isSafeMode ?? (() => isServerRecoverySafeMode());
    this.createTransportFn = options.createTransport ?? defaultSpawnTransport;
    this.readClientVersionFn = options.readClientVersion ?? readCodePilotVersion;
  }

  get activeProfileCount(): number {
    return this.slots.size;
  }

  hasActiveProcess(profile: AntigravityProcessProfile): boolean {
    return this.slots.has(profile);
  }

  /**
   * Resolve or lazily spawn the `agy acp` process for the requested profile.
   * At most two processes (`plain` and `skip_permissions`) can exist at once.
   */
  async getClient(profile: AntigravityProcessProfile = 'plain'): Promise<ManagedAntigravityProcess> {
    if (this.isSafeModeFn()) {
      throw new Error('Antigravity ACP is disabled while CodePilot is in recovery safe mode');
    }

    const existing = this.slots.get(profile);
    if (existing) {
      const managed = await existing.promise;
      if (!managed.client.isClosed) {
        this.scheduleIdleTimer(profile, existing);
        return managed;
      }
      if (this.slots.get(profile) === existing) {
        this.clearSlot(profile, existing);
      }
    }

    const binary = this.findBinaryFn();
    if (!binary) {
      this.lastAvailability = { kind: 'not_installed' };
      throw new Error('Antigravity binary (agy) not found on PATH');
    }

    const generation = ++this.nextGeneration;
    const args = getAntigravityAcpArgs(profile);

    const slot: ProfileSlot = {
      generation,
      promise: null as unknown as Promise<ManagedAntigravityProcess>,
      resolved: null,
      idleTimer: null,
    };

    const startPromise = (async (): Promise<ManagedAntigravityProcess> => {
      let clientVersion: string;
      try {
        clientVersion = await this.readClientVersionFn();
      } catch (err) {
        this.clearSlot(profile, slot);
        const reason = err instanceof Error ? err.message : String(err);
        this.lastAvailability = { kind: 'spawn_failed', binary, reason };
        throw err;
      }

      let transport: AntigravityAcpTransport;
      try {
        transport = this.createTransportFn({ binary, args, profile });
      } catch (err) {
        this.clearSlot(profile, slot);
        const reason = err instanceof Error ? err.message : String(err);
        this.lastAvailability = { kind: 'spawn_failed', binary, reason };
        throw new Error(`Antigravity ACP spawn failed: ${reason}`);
      }

      const client = new AntigravityAcpClient(transport, {
        version: clientVersion,
        requestTimeoutMs: this.requestTimeoutMs,
        onActivity: () => {
          if (this.slots.get(profile) === slot) {
            this.scheduleIdleTimer(profile, slot);
          }
        },
      });

      client.onClose(() => {
        if (this.slots.get(profile) === slot) {
          this.clearSlot(profile, slot);
        }
      });

      try {
        const init = await client.initialize();
        const managed: ManagedAntigravityProcess = {
          profile,
          client,
          transport,
          binary,
          initializeResult: init,
          generation,
        };
        slot.resolved = managed;
        if (this.slots.get(profile) === slot) {
          this.lastAvailability = {
            kind: 'ready',
            binary,
            version: init.agentInfo.version,
            agentName: init.agentInfo.name,
          };
          this.scheduleIdleTimer(profile, slot);
        }
        return managed;
      } catch (err) {
        this.clearSlot(profile, slot);
        await client.dispose().catch(() => undefined);
        const reason = err instanceof Error ? err.message : String(err);
        if (err instanceof AntigravityProtocolVersionError) {
          const agentVersion =
            err.agentInfo && typeof err.agentInfo === 'object' && 'version' in err.agentInfo
              ? String((err.agentInfo as { version?: unknown }).version ?? '')
              : undefined;
          this.lastAvailability = {
            kind: 'incompatible_version',
            binary,
            reason,
            protocolVersion: err.protocolVersion,
            ...(agentVersion ? { agentVersion } : {}),
          };
          throw err;
        }
        this.lastAvailability = { kind: 'spawn_failed', binary, reason };
        throw new Error(`Antigravity ACP initialize failed: ${reason}`);
      }
    })();

    slot.promise = startPromise;
    this.slots.set(profile, slot);
    return startPromise;
  }

  /** Non-spawning availability check for status UI. */
  getAvailability(): AntigravityAvailability {
    if (this.lastAvailability.kind === 'ready' && this.slots.size > 0) {
      return this.lastAvailability;
    }
    const binary = this.findBinaryFn();
    if (!binary) {
      this.lastAvailability = { kind: 'not_installed' };
      return this.lastAvailability;
    }
    if (
      this.lastAvailability.kind === 'unknown'
      || this.lastAvailability.kind === 'not_installed'
      || (this.lastAvailability.kind === 'ready' && this.slots.size === 0)
    ) {
      // Never spawn `agy --version` while recovery safe mode is active.
      const version = this.isSafeModeFn() ? null : this.probeVersionFn(binary);
      this.lastAvailability = { kind: 'installed_idle', binary, version };
    }
    return this.lastAvailability;
  }

  refreshAvailability(): AntigravityAvailability {
    if (this.slots.size > 0 && this.lastAvailability.kind === 'ready') {
      return this.lastAvailability;
    }
    resetAntigravityBinaryCacheForTests();
    this.lastAvailability = { kind: 'unknown' };
    return this.getAvailability();
  }

  async disposeProfile(profile: AntigravityProcessProfile): Promise<void> {
    const slot = this.slots.get(profile);
    if (!slot) return;
    this.clearSlot(profile, slot);
    try {
      const managed = await slot.promise;
      await managed.client.dispose();
    } catch {
      // Ignore startup errors during disposal.
    }
  }

  async disposeAll(): Promise<void> {
    const profiles = [...this.slots.keys()];
    await Promise.all(profiles.map((profile) => this.disposeProfile(profile)));
    this.lastAvailability = { kind: 'unknown' };
  }

  private scheduleIdleTimer(profile: AntigravityProcessProfile, slot: ProfileSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (this.idleTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      slot.idleTimer = null;
      if (this.slots.get(profile) !== slot) return;
      const managed = slot.resolved;
      if (!managed) return;
      if (managed.client.hasActiveWork()) {
        // Active turn or pending RPC — never tear down underneath an active chat.
        this.scheduleIdleTimer(profile, slot);
        return;
      }
      void this.disposeProfile(profile);
    }, this.idleTimeoutMs);
    timer.unref?.();
    slot.idleTimer = timer;
  }

  private clearSlot(profile: AntigravityProcessProfile, slot: ProfileSlot): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (this.slots.get(profile) === slot) {
      this.slots.delete(profile);
    }
  }
}

// ── Default process-wide singleton (shared across Next route bundles) ──

const PROCESS_MANAGER_KEY = Symbol.for('codepilot.antigravity.process-manager.v1');

function getDefaultManager(): AntigravityProcessManager {
  const holder = globalThis as typeof globalThis & {
    [PROCESS_MANAGER_KEY]?: AntigravityProcessManager;
  };
  if (!holder[PROCESS_MANAGER_KEY]) {
    holder[PROCESS_MANAGER_KEY] = new AntigravityProcessManager();
  }
  return holder[PROCESS_MANAGER_KEY]!;
}

export function getAntigravityAcpClient(
  profile: AntigravityProcessProfile = 'plain',
): Promise<ManagedAntigravityProcess> {
  return getDefaultManager().getClient(profile);
}

export function getAntigravityAvailability(): AntigravityAvailability {
  return getDefaultManager().getAvailability();
}

export function refreshAntigravityAvailability(): AntigravityAvailability {
  return getDefaultManager().refreshAvailability();
}

export function disposeAntigravityAcpProfile(
  profile: AntigravityProcessProfile,
): Promise<void> {
  return getDefaultManager().disposeProfile(profile);
}

export function disposeAntigravityAcpProcesses(): Promise<void> {
  return getDefaultManager().disposeAll();
}

export async function __resetAntigravityManagerForTest(): Promise<void> {
  const holder = globalThis as typeof globalThis & {
    [PROCESS_MANAGER_KEY]?: AntigravityProcessManager;
  };
  if (holder[PROCESS_MANAGER_KEY]) {
    await holder[PROCESS_MANAGER_KEY]!.disposeAll();
  }
  resetAntigravityBinaryCacheForTests();
  holder[PROCESS_MANAGER_KEY] = new AntigravityProcessManager();
}
