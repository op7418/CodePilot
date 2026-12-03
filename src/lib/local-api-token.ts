import crypto from 'node:crypto';
import fs from 'node:fs';

export const LOCAL_API_TOKEN_HEADER = 'x-codepilot-app-token';
export const LOCAL_API_TOKEN_REQUIRE_ENV = 'CODEPILOT_REQUIRE_API_TOKEN';
export const LOCAL_API_TOKEN_FILE_ENV = 'CODEPILOT_API_TOKEN_FILE';

interface LocalApiTokenRuntimeState {
  consumed: boolean;
  token: string | null;
}

const RUNTIME_STATE_KEY = Symbol.for('codepilot.local-api-token-state');

function runtimeState(): LocalApiTokenRuntimeState {
  const root = globalThis as typeof globalThis & {
    [RUNTIME_STATE_KEY]?: LocalApiTokenRuntimeState;
  };
  if (!root[RUNTIME_STATE_KEY]) {
    root[RUNTIME_STATE_KEY] = {
      consumed: false,
      token: null,
    };
  }
  return root[RUNTIME_STATE_KEY]!;
}

/**
 * Always read the requirement flag live from `process.env`.
 *
 * `CODEPILOT_REQUIRE_API_TOKEN` is NOT a secret. Keeping it in `process.env`
 * guarantees fail-closed 403 behavior even if an execution context cannot see
 * `globalThis` state populated by `instrumentation.ts`.
 */
export function isLocalApiTokenRequired(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[LOCAL_API_TOKEN_REQUIRE_ENV] === '1';
}

function unlinkQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Best-effort cleanup; ignore ENOENT or already-deleted files.
  }
}

/**
 * Consume the one-shot per-launch API token file into process-global memory,
 * unlink the file immediately, and delete `CODEPILOT_API_TOKEN_FILE` from
 * `process.env` so no child process can discover or inherit it.
 *
 * `CODEPILOT_REQUIRE_API_TOKEN` is intentionally preserved in `process.env`.
 */
export function consumeLocalApiTokenEnvironment(
  env: Record<string, string | undefined> = process.env,
): { required: boolean; loaded: boolean } {
  const state = runtimeState();
  const tokenFilePath = env[LOCAL_API_TOKEN_FILE_ENV]?.trim();
  delete env[LOCAL_API_TOKEN_FILE_ENV];

  if (state.consumed) {
    if (tokenFilePath) unlinkQuietly(tokenFilePath);
    return {
      required: isLocalApiTokenRequired(env),
      loaded: state.token !== null,
    };
  }

  state.consumed = true;
  if (!tokenFilePath) {
    state.token = null;
    return {
      required: isLocalApiTokenRequired(env),
      loaded: false,
    };
  }

  try {
    const raw = fs.readFileSync(tokenFilePath, 'utf-8').trim();
    state.token = raw.length >= 32 ? raw : null;
  } catch {
    state.token = null;
  } finally {
    unlinkQuietly(tokenFilePath);
  }

  return {
    required: isLocalApiTokenRequired(env),
    loaded: state.token !== null,
  };
}

export function verifyLocalApiToken(
  candidate: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const state = runtimeState();
  if (!state.consumed && env[LOCAL_API_TOKEN_FILE_ENV]) {
    consumeLocalApiTokenEnvironment(env);
  }
  const expected = state.token;
  if (!expected || !candidate) return false;

  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.length !== candidateBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, candidateBuf);
}

/** Test-only helper to configure process-global token state deterministically. */
export function setLocalApiTokenForTesting(token: string | null): void {
  const state = runtimeState();
  state.consumed = true;
  state.token = token;
}

/** Test-only helper to reset process-global token state between tests. */
export function resetLocalApiTokenForTesting(): void {
  const state = runtimeState();
  state.consumed = false;
  state.token = null;
}

/**
 * Defense-in-depth helper: strip any `CODEPILOT_API_TOKEN*` env vars before
 * spawning child processes (Bash, MCP stdio, Claude SDK). `CODEPILOT_REQUIRE_API_TOKEN`
 * is intentionally not a secret and does not carry the token.
 */
export function stripLocalApiTokenEnv<T extends Record<string, string | undefined>>(
  env: T,
): T {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('CODEPILOT_API_TOKEN')) {
      delete env[key];
    }
  }
  return env;
}
