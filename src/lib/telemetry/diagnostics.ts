import { PROVIDER_CALL_SCENES } from '../provider-call-policy';

/** Low-cardinality telemetry dimensions. Never put caller-provided strings in these tags. */
const CALL_SCENES = new Set<string>(PROVIDER_CALL_SCENES);
const FAILURE_KINDS = new Set([
  'http_4xx', 'http_5xx', 'dns', 'transport', 'timeout', 'credentials', 'model_unsupported',
  'no_output', 'cancelled', 'other',
]);

export function telemetryCallScene(value: unknown): string {
  return typeof value === 'string' && CALL_SCENES.has(value) ? value : 'unknown';
}

export function telemetryFailureKind(value: unknown): string {
  return typeof value === 'string' && FAILURE_KINDS.has(value) ? value : 'other';
}

/**
 * Tool identity is only ever reported as one of these buckets. MCP tool names
 * and `codepilot_*` surfaces are user-defined or numerous, so they collapse to
 * a fixed bucket instead of becoming tag cardinality.
 */
const BUILTIN_TOOL_NAMES = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'Skill', 'Agent'] as const;
const TOOL_CLASSES = new Set<string>([
  ...BUILTIN_TOOL_NAMES.map((name) => name.toLowerCase()),
  'mcp',
  'codepilot',
  'other',
  'unknown',
]);
const BUILTIN_TOOL_CLASS_BY_NAME = new Map<string, string>(
  BUILTIN_TOOL_NAMES.map((name) => [name, name.toLowerCase()]),
);

/** Spawn errno codes we are willing to name; anything else is `other`. */
const TOOL_SPAWN_CODES = new Set([
  'eperm', 'enoent', 'eacces', 'eagain', 'emfile', 'enfile',
  'enomem', 'enoexec', 'etimedout', 'e2big', 'enametoolong', 'other',
]);

export function telemetryToolClass(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return 'unknown';
  const builtin = BUILTIN_TOOL_CLASS_BY_NAME.get(value);
  if (builtin) return builtin;
  if (value.startsWith('mcp__')) return 'mcp';
  if (value.startsWith('codepilot_')) return 'codepilot';
  // Already-normalized values arrive here when the sanitizer re-validates a tag.
  if (TOOL_CLASSES.has(value)) return value;
  return 'other';
}

export function telemetryToolSpawnCode(value: unknown): string {
  if (typeof value !== 'string') return 'other';
  const normalized = value.toLowerCase();
  return TOOL_SPAWN_CODES.has(normalized) ? normalized : 'other';
}
