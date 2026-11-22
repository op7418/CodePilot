/**
 * Default-deny policy for Sentry event/exception text.
 *
 * Sentry's own auto-capture paths (uncaught exceptions, unhandled rejections,
 * and any current or future SDK auto-instrumentation) hand us the raw thrown
 * message. For a tool or shell failure that string is user content: script
 * output, account names, LAN addresses, directory listings. Truncation and
 * path scrubbing are not enough, so only the fixed strings this module owns
 * survive; everything else becomes the placeholder while the exception type,
 * mechanism and real stack frames still carry the grouping signal.
 *
 * Keep this module free of app imports: `database-recovery.ts` already
 * depends on the sanitizer, so the sanitizer must not depend on it back.
 */

export const TELEMETRY_UNCLASSIFIED_MESSAGE = '[unclassified-message]';

/** Fixed messages produced by our own capture helpers and smoke fixtures. */
const CONTROLLED_MESSAGES: ReadonlySet<string> = new Set([
  'chat.collection_failed',
  'provider.request_failed',
  'provider.unknown_failure',
  'server.utility_process_failed',
  'telemetry.normalized_failure',
  'telemetry.product_fault',
  'telemetry.unknown_failure',
  'tool.spawn_failed',
  'CODEPILOT_MESSAGE_PERSISTENCE_FAILED',
  'CODEPILOT_TELEMETRY_SMOKE_RENDERER',
  'CODEPILOT_TELEMETRY_SMOKE_NEXT_SERVER',
  'CODEPILOT_TELEMETRY_SMOKE_ELECTRON_MAIN',
]);

/**
 * Anchored shapes for the few product errors whose message is a fixed code
 * plus enum fields. They must stay fully anchored and enum-bounded — a loose
 * "looks like a token" rule would let a one-word tool output (a username)
 * through.
 */
const CONTROLLED_MESSAGE_PATTERNS: readonly RegExp[] = [
  /^CODEPILOT_DB_STARTUP_BLOCKED code=[a-z_]{1,48} preservation=[a-z_]{1,32}$/,
  /^node_grep_[a-z_]{1,48}$/,
  /^node_grep_worker_exit_-?\d{1,10}$/,
];

/** True only for text the telemetry module itself owns. */
export function isControlledTelemetryMessage(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) return false;
  if (CONTROLLED_MESSAGES.has(value)) return true;
  return CONTROLLED_MESSAGE_PATTERNS.some((pattern) => pattern.test(value));
}
