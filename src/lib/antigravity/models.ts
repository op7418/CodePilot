/**
 * Antigravity model discovery, strict Gemini-only filtering, and `thought_level`
 * extraction.
 *
 * Model sources (never hardcodes a model list; never creates an empty ACP
 * session because `session/new` persists into `agy conversations list`):
 *   1. Active session `configOptions` (from `session/new`, `session/resume`,
 *      or `config_option_update`) — authoritative for the session's current
 *      model and its exact `thought_level` options.
 *   2. `agy models` CLI (piped TSV `<modelId>\t<Display Name>`) — used when
 *      no ACP session has been opened yet, bounded by a short timeout and
 *      never invoked on passive `cacheOnly` full-catalog reads.
 *
 * Policy (U2): only model IDs starting with `gemini-` are exposed. Claude and
 * any other non-Gemini prefixes are filtered out in BOTH model listing and
 * server-side route validation.
 *
 * Policy (Phase 2 #9): `thought_level` options come strictly from `agy`'s own
 * responses (`configOptions.thought_level` for active sessions, or the explicit
 * `<base>-<thought_level>` variant rows emitted by `agy models`), never guessed
 * from bare model names.
 */

import { spawn } from 'node:child_process';
import type { ProviderModelGroup } from '@/types';
import { isServerRecoverySafeMode } from '../server-recovery-safe-mode';
import { ANTIGRAVITY_ALLOWED_ARGS } from './args';
import { buildAntigravityLaunch, findAntigravityBinary } from './binary-discovery';
import { buildAntigravityAcpEnv } from './process-manager';
import type { AcpConfigOption, AcpModelOption, AcpSessionOpenResult } from './types';

export const ANTIGRAVITY_ACCOUNT_PROVIDER_ID = 'antigravity_account' as const;
const ANTIGRAVITY_MODEL_PREFIX = 'gemini-';

/**
 * Canonical ascending order for `thought_level` options returned by `agy`.
 */
const ANTIGRAVITY_THOUGHT_LEVEL_ORDER = ['low', 'medium', 'high', 'xhigh'] as const;

/**
 * Known `thought_level` suffixes that `agy models` / `availableModels` append
 * to base model IDs (e.g. `gemini-4-neon-low` -> `gemini-4-neon` + `low`).
 * Never used to guess unavailable thought levels for a model; used strictly to
 * split/match explicit variant IDs emitted by `agy`.
 */
export const ANTIGRAVITY_VARIANT_THOUGHT_SUFFIXES: ReadonlySet<string> = new Set(
  ANTIGRAVITY_THOUGHT_LEVEL_ORDER,
);

export interface ParsedAntigravityModelSelection {
  readonly requestedModelId: string;
  readonly baseModelId: string;
  readonly variantThoughtLevel?: string;
  readonly isExactBaseModel: boolean;
}

/**
 * Resolve a requested Gemini model ID into `{ baseModelId, variantThoughtLevel }`
 * against optional session `configOptions`.
 *
 * Examples:
 * - `gemini-4-neon` → `{ baseModelId: 'gemini-4-neon', isExactBaseModel: true }`
 * - `gemini-4-neon-low` → `{ baseModelId: 'gemini-4-neon', variantThoughtLevel: 'low', isExactBaseModel: false }`
 * - `gemini-pro-orchestrator-neon` → `{ baseModelId: 'gemini-pro-orchestrator-neon', isExactBaseModel: true }`
 */
export function parseAntigravityModelSelection(
  requestedModelId: string,
  configOptions?: readonly AcpConfigOption[],
): ParsedAntigravityModelSelection {
  const trimmed = requestedModelId.trim();
  const modelOpt = configOptions?.find((o) => o.id === 'model' || o.category === 'model');
  const knownBaseIds = new Set(
    (modelOpt?.options ?? [])
      .map((o) => (typeof o.value === 'string' ? o.value.trim() : ''))
      .filter((v) => isAllowedAntigravityModelId(v)),
  );

  if (knownBaseIds.has(trimmed)) {
    return {
      requestedModelId: trimmed,
      baseModelId: trimmed,
      isExactBaseModel: true,
    };
  }

  for (const base of knownBaseIds) {
    if (trimmed.startsWith(`${base}-`)) {
      const suffix = trimmed.slice(base.length + 1);
      if (suffix.length > 0) {
        return {
          requestedModelId: trimmed,
          baseModelId: base,
          variantThoughtLevel: suffix,
          isExactBaseModel: false,
        };
      }
    }
  }

  const lastDash = trimmed.lastIndexOf('-');
  if (lastDash > ANTIGRAVITY_MODEL_PREFIX.length) {
    const candidateBase = trimmed.slice(0, lastDash);
    const candidateSuffix = trimmed.slice(lastDash + 1);
    if (
      ANTIGRAVITY_VARIANT_THOUGHT_SUFFIXES.has(candidateSuffix)
      && isAllowedAntigravityModelId(candidateBase)
    ) {
      return {
        requestedModelId: trimmed,
        baseModelId: candidateBase,
        variantThoughtLevel: candidateSuffix,
        isExactBaseModel: false,
      };
    }
  }

  return {
    requestedModelId: trimmed,
    baseModelId: trimmed,
    isExactBaseModel: true,
  };
}

/**
 * Validate whether `requestedModelId` (either a variant ID from `agy models`
 * like `gemini-4-neon-low` OR a base model ID from `configOptions` like
 * `gemini-4-neon`) belongs to the discovered Gemini catalog.
 *
 * Strictly enforces U2 (`gemini-*` only) and rejects arbitrary prefixes like
 * `gemini-4` (whose suffix `neon` is not a thought level).
 */
export function matchesAntigravityCatalogModel(
  requestedModelId: string,
  catalogModelIds: readonly string[],
): boolean {
  if (!isAllowedAntigravityModelId(requestedModelId)) return false;
  if (catalogModelIds.includes(requestedModelId)) return true;

  // Base model ID matched against CLI variant entries (`<base>-<thought_level>`).
  const hasMatchingVariant = catalogModelIds.some((entry) => {
    if (!entry.startsWith(`${requestedModelId}-`)) return false;
    const suffix = entry.slice(requestedModelId.length + 1);
    return ANTIGRAVITY_VARIANT_THOUGHT_SUFFIXES.has(suffix);
  });
  if (hasMatchingVariant) return true;

  // Variant model ID matched against a base model entry (e.g. session configOptions).
  const parsed = parseAntigravityModelSelection(requestedModelId);
  if (!parsed.isExactBaseModel && catalogModelIds.includes(parsed.baseModelId)) {
    return true;
  }

  return false;
}

const CACHE_TTL_MS = 5 * 60_000;
const SESSION_CONFIG_TTL_MS = 5 * 60_000;
const MAX_SESSION_CONFIG_ENTRIES = 64;
/**
 * Real `agy models` cold CLI startup + network fetch takes ~3.5–5s on macOS;
 * 10s bounds cold discovery while preventing false timeouts on first load.
 */
export const DEFAULT_ANTIGRAVITY_MODELS_TIMEOUT_MS = 10_000;
const FAILURE_COOLDOWN_MS = 5_000;

export interface AntigravityDiscoveredModel {
  readonly modelId: string;
  readonly name: string;
  /** Populated ONLY when observed from `configOptions` for the current model. */
  readonly supportedThoughtLevels?: readonly string[];
  readonly currentThoughtLevel?: string;
}

export interface AntigravityModelFetchOptions {
  /** Scope model/thought_level lookup to a specific ACP/chat session. */
  readonly sessionId?: string;
  readonly force?: boolean;
  readonly cacheOnly?: boolean;
  readonly timeoutMs?: number;
}

/**
 * U2 policy gate: Antigravity Runtime exposes Gemini-family models only
 * (including the three `gemini-pro-orchestrator*` entries). Claude and any
 * other prefixes are excluded everywhere on the server and in pickers.
 */
export function isAllowedAntigravityModelId(modelId: unknown): modelId is string {
  if (typeof modelId !== 'string') return false;
  const trimmed = modelId.trim();
  return trimmed.length > ANTIGRAVITY_MODEL_PREFIX.length
    && trimmed.startsWith(ANTIGRAVITY_MODEL_PREFIX)
    && trimmed === modelId;
}

function stripVariantLabelSuffix(label: string, suffix: string): string {
  const escaped = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return label.replace(new RegExp(`\\s*\\((?:${escaped}|extra)\\)\\s*$`, 'i'), '').trim() || label;
}

function sortObservedThoughtLevels(levels: ReadonlySet<string>): string[] {
  const ordered: string[] = [];
  for (const level of ANTIGRAVITY_THOUGHT_LEVEL_ORDER) {
    if (levels.has(level)) ordered.push(level);
  }
  for (const level of levels) {
    if (!ordered.includes(level)) ordered.push(level);
  }
  return ordered;
}

function foldAntigravityVariantModels(
  rawEntries: ReadonlyArray<{ readonly id: string; readonly label: string }>,
): AntigravityDiscoveredModel[] {
  const grouped = new Map<string, { name: string; thoughtLevels: Set<string> }>();

  for (const { id, label } of rawEntries) {
    if (!isAllowedAntigravityModelId(id)) continue;

    const parsed = parseAntigravityModelSelection(id);
    const canonicalId = parsed.baseModelId;
    let entry = grouped.get(canonicalId);
    if (!entry) {
      const canonicalName = parsed.variantThoughtLevel
        ? stripVariantLabelSuffix(label || canonicalId, parsed.variantThoughtLevel)
        : (label || canonicalId);
      entry = { name: canonicalName, thoughtLevels: new Set<string>() };
      grouped.set(canonicalId, entry);
    }
    if (parsed.variantThoughtLevel) {
      entry.thoughtLevels.add(parsed.variantThoughtLevel);
    }
  }

  const models: AntigravityDiscoveredModel[] = [];
  for (const [modelId, entry] of grouped) {
    models.push({
      modelId,
      name: entry.name,
      ...(entry.thoughtLevels.size > 0
        ? { supportedThoughtLevels: sortObservedThoughtLevels(entry.thoughtLevels) }
        : {}),
    });
  }
  return models;
}

/**
 * Parse `agy models` output (piped TSV `<id>\t<Display Name>` or TTY space-
 * padded columns), apply the strict `gemini-` prefix filter (U2), and fold
 * explicit thought-level variant rows (`gemini-4-neon-low/medium/high/xhigh`)
 * into canonical base model entries (`gemini-4-neon`) matching `configOptions`.
 *
 * Folding eliminates dual conflicting controls between model variant IDs and
 * the effort selector: models are selected by base ID, and thinking effort is
 * controlled solely via `session/set_config_option("thought_level", ...)`.
 * Each folded base model preserves ONLY the exact `supportedThoughtLevels`
 * actually enumerated by `agy models` for that model (bare models without
 * variant rows keep `supportedThoughtLevels: undefined`).
 */
export function parseAntigravityModelsOutput(stdout: string): AntigravityDiscoveredModel[] {
  const rawEntries: Array<{ id: string; label: string }> = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    let id: string;
    let label: string;
    const tabIndex = line.indexOf('\t');
    if (tabIndex > 0) {
      id = line.slice(0, tabIndex).trim();
      label = line.slice(tabIndex + 1).trim();
    } else {
      const cols = line.split(/\s{2,}/);
      if (cols.length < 2) continue;
      id = cols[0].trim();
      label = cols.slice(1).join(' ').trim();
    }

    rawEntries.push({ id, label });
  }

  return foldAntigravityVariantModels(rawEntries);
}

/**
 * Extract `thought_level` choices strictly from `configOptions` for `modelId`.
 * Returns `null` whenever `configOptions` is not currently active for `modelId`
 * (never infers effort levels from model names).
 */
export function getAntigravityThoughtLevelsForModel(
  configOptions: readonly AcpConfigOption[] | undefined,
  modelId: string,
): { readonly levels: readonly string[]; readonly currentValue?: string } | null {
  if (!Array.isArray(configOptions) || !isAllowedAntigravityModelId(modelId)) return null;
  const modelOpt = configOptions.find((o) => o.id === 'model');
  const thoughtOpt = configOptions.find((o) => o.id === 'thought_level');
  if (!modelOpt || !thoughtOpt) return null;
  if (modelOpt.currentValue !== modelId) return null;
  const levels = thoughtOpt.options
    .map((opt: { value?: unknown }) => opt.value)
    .filter((val: unknown): val is string => typeof val === 'string' && val.trim().length > 0);
  if (levels.length === 0) return null;
  return {
    levels,
    ...(typeof thoughtOpt.currentValue === 'string' ? { currentValue: thoughtOpt.currentValue } : {}),
  };
}

/**
 * Extract filtered Gemini models from ACP `configOptions` (`session/new`,
 * `session/resume`, or `config_option_update`). Only the active model receives
 * `supportedThoughtLevels` from `configOptions.thought_level`.
 */
export function extractAntigravityModelsFromConfigOptions(
  configOptions: readonly AcpConfigOption[] | undefined,
): AntigravityDiscoveredModel[] {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.find((o) => o.id === 'model');
  if (!modelOpt || !Array.isArray(modelOpt.options)) return [];

  const models: AntigravityDiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const opt of modelOpt.options) {
    if (!isAllowedAntigravityModelId(opt.value) || seen.has(opt.value)) continue;
    seen.add(opt.value);
    const thought = getAntigravityThoughtLevelsForModel(configOptions, opt.value);
    models.push({
      modelId: opt.value,
      name: opt.name || opt.value,
      ...(thought
        ? {
            supportedThoughtLevels: thought.levels,
            ...(thought.currentValue ? { currentThoughtLevel: thought.currentValue } : {}),
          }
        : {}),
    });
  }
  return models;
}

/**
 * Extract filtered Gemini models from a `session/new` or `session/resume`
 * result, preferring `configOptions` when present and falling back to
 * `models.availableModels`.
 */
export function extractAntigravityModelsFromSessionOpen(
  open: AcpSessionOpenResult,
): AntigravityDiscoveredModel[] {
  const fromConfig = extractAntigravityModelsFromConfigOptions(open.configOptions);
  if (fromConfig.length > 0) return fromConfig;
  const rawModels: readonly AcpModelOption[] = open.models?.availableModels ?? [];
  return foldAntigravityVariantModels(
    rawModels.map((m) => ({ id: m.modelId, label: m.name || m.modelId })),
  );
}

// ── In-process cache + bounded `agy models` CLI runner ──────────────

interface CacheEntry {
  fetchedAt: number;
  models: readonly AntigravityDiscoveredModel[];
}

interface SessionConfigCacheEntry {
  recordedAt: number;
  configOptions: readonly AcpConfigOption[];
}

type FetchModelsCliFn = (timeoutMs: number) => Promise<readonly AntigravityDiscoveredModel[]>;

let cliCache: CacheEntry | null = null;
const sessionConfigBySessionId = new Map<string, SessionConfigCacheEntry>();
let cacheGeneration = 0;
let activeFetch: { generation: number; promise: Promise<readonly AntigravityDiscoveredModel[]> } | null = null;
let failureCooldownUntil = 0;
let customCliFetcherForTest: FetchModelsCliFn | null = null;

function runAgyModelsCli(timeoutMs: number): Promise<readonly AntigravityDiscoveredModel[]> {
  if (customCliFetcherForTest) {
    return customCliFetcherForTest(timeoutMs);
  }
  if (isServerRecoverySafeMode()) {
    return Promise.resolve([]);
  }
  const binary = findAntigravityBinary();
  if (!binary) {
    return Promise.resolve([]);
  }

  return new Promise<readonly AntigravityDiscoveredModel[]>((resolve, reject) => {
    const launch = buildAntigravityLaunch(binary, ANTIGRAVITY_ALLOWED_ARGS.models);
    const proc = spawn(launch.command, launch.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      env: buildAntigravityAcpEnv(process.env, process.platform),
    });

    const stdoutChunks: Buffer[] = [];
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      finish(() => reject(new Error(`agy models timed out after ${timeoutMs}ms`)));
    }, timeoutMs);
    timer.unref?.();

    proc.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    proc.stderr.on('data', () => {
      // Drain stderr ("Fetching available models...") so child never blocks.
    });
    proc.once('error', (err) => {
      finish(() => reject(err));
    });
    proc.once('exit', (code) => {
      if (code !== 0) {
        finish(() => reject(new Error(`agy models exited with code ${String(code)}`)));
        return;
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      finish(() => resolve(parseAntigravityModelsOutput(stdout)));
    });
  });
}

/**
 * Record `configOptions` observed from a specific live ACP session
 * (`session/new`, `session/resume`, `config_option_update`). Scoped per
 * session with a bounded TTL so one chat's active model / `thought_level`
 * never leaks into another chat and never blocks `agy models` refreshes.
 */
export function recordAntigravitySessionConfigOptions(
  sessionId: string,
  configOptions: readonly AcpConfigOption[] | undefined,
  now = Date.now(),
): void {
  const key = sessionId.trim();
  if (!key || !Array.isArray(configOptions) || configOptions.length === 0) return;

  // Refresh insertion order for FIFO/LRU eviction.
  sessionConfigBySessionId.delete(key);
  sessionConfigBySessionId.set(key, {
    recordedAt: now,
    configOptions: configOptions.map((opt) => ({
      ...opt,
      options: [...opt.options],
    })),
  });

  while (sessionConfigBySessionId.size > MAX_SESSION_CONFIG_ENTRIES) {
    const oldestKey = sessionConfigBySessionId.keys().next().value;
    if (oldestKey === undefined) break;
    sessionConfigBySessionId.delete(oldestKey);
  }
}

export function getAntigravitySessionConfigOptions(
  sessionId: string,
  now = Date.now(),
): readonly AcpConfigOption[] | null {
  const key = sessionId.trim();
  if (!key) return null;
  const entry = sessionConfigBySessionId.get(key);
  if (!entry) return null;
  if (now - entry.recordedAt >= SESSION_CONFIG_TTL_MS) {
    sessionConfigBySessionId.delete(key);
    return null;
  }
  return entry.configOptions;
}

export function clearAntigravitySessionConfigOptions(sessionId: string): void {
  const key = sessionId.trim();
  if (!key) return;
  sessionConfigBySessionId.delete(key);
}

export function invalidateAntigravityModelsCache(): void {
  cacheGeneration += 1;
  cliCache = null;
  sessionConfigBySessionId.clear();
  activeFetch = null;
  failureCooldownUntil = 0;
}

export function __setAntigravityModelsFetcherForTest(fn: FetchModelsCliFn | null): void {
  customCliFetcherForTest = fn;
}

/**
 * Return Antigravity's discovered Gemini models.
 *
 * - When `options.sessionId` is provided and has a non-expired per-session
 *   `configOptions` snapshot (and `!options.force`), returns that session's
 *   models with exact `thought_level` options for its active model.
 * - Otherwise serves the TTL-bounded `agy models` cache, or runs `agy models`
 *   when not `cacheOnly` and not in recovery safe mode.
 */
export async function listAntigravityModels(
  options: AntigravityModelFetchOptions = {},
): Promise<readonly AntigravityDiscoveredModel[]> {
  const now = Date.now();
  if (!options.force && options.sessionId) {
    const sessionConfig = getAntigravitySessionConfigOptions(options.sessionId, now);
    if (sessionConfig) {
      const fromSession = extractAntigravityModelsFromConfigOptions(sessionConfig);
      if (fromSession.length > 0) return fromSession;
    }
  }

  if (options.cacheOnly) {
    return cliCache?.models ?? [];
  }

  if (!options.force && cliCache && now - cliCache.fetchedAt < CACHE_TTL_MS) {
    return cliCache.models;
  }

  if (!options.force && now < failureCooldownUntil) {
    return cliCache?.models ?? [];
  }

  if (activeFetch && activeFetch.generation === cacheGeneration) {
    return activeFetch.promise;
  }

  const generation = cacheGeneration;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ANTIGRAVITY_MODELS_TIMEOUT_MS;

  const entry: { generation: number; promise: Promise<readonly AntigravityDiscoveredModel[]> } = {
    generation,
    promise: Promise.resolve([]),
  };
  const promise = (async () => {
    try {
      const raw = await runAgyModelsCli(timeoutMs);
      // Enforce U2 filter even on injected/cached results.
      const filtered = raw.filter((m) => isAllowedAntigravityModelId(m.modelId));
      if (generation === cacheGeneration && filtered.length > 0) {
        cliCache = { fetchedAt: Date.now(), models: filtered };
      }
      return filtered;
    } catch (err) {
      if (generation === cacheGeneration) {
        failureCooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
      }
      throw err;
    } finally {
      if (activeFetch === entry) {
        activeFetch = null;
      }
    }
  })();

  entry.promise = promise;
  activeFetch = entry;
  return promise;
}

/**
 * Build the `ProviderModelGroup` for the `antigravity_account` virtual
 * provider. Returns `null` when no Gemini models are currently available.
 */
export async function buildAntigravityProviderModelGroup(
  options: AntigravityModelFetchOptions = {},
): Promise<ProviderModelGroup | null> {
  const models = await listAntigravityModels(options);
  if (models.length === 0) return null;

  return {
    provider_id: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
    provider_name: 'Antigravity',
    provider_type: 'antigravity',
    preset_key: ANTIGRAVITY_ACCOUNT_PROVIDER_ID,
    protocol: 'antigravity',
    compat: 'antigravity_account',
    models: models.map((m) => ({
      value: m.modelId,
      label: m.name,
      capabilities:
        m.supportedThoughtLevels && m.supportedThoughtLevels.length > 0
          ? {
              reasoning: true,
              toolUse: true,
              supportsEffort: true,
              supportedEffortLevels: [...m.supportedThoughtLevels],
            }
          : {
              toolUse: true,
            },
    })),
  };
}
