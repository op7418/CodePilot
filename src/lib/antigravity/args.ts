/**
 * Allowlist of CLI argument vectors that CodePilot is permitted to pass to
 * the user-installed `agy` binary.
 *
 * All subprocess spawns under `src/lib/antigravity/` MUST source their argv
 * from this constant (see Antigravity compliance boundary #1).
 */

export const ANTIGRAVITY_ALLOWED_ARGS = Object.freeze({
  acpPlain: Object.freeze(['acp'] as const),
  acpSkipPermissions: Object.freeze(['acp', '--dangerously-skip-permissions'] as const),
  version: Object.freeze(['--version'] as const),
  models: Object.freeze(['models'] as const),
  usage: Object.freeze(['-p', '/usage', '--output-format', 'json'] as const),
});

export type AntigravityAllowedInvocation = keyof typeof ANTIGRAVITY_ALLOWED_ARGS;

/**
 * Process-level ACP profile.
 * - `plain`: default process; permission mode is controlled per session via `session/set_mode`.
 * - `skip_permissions`: dedicated process for Full Access (Turbo) sessions only.
 */
export type AntigravityProcessProfile = 'plain' | 'skip_permissions';

export function getAntigravityAcpArgs(profile: AntigravityProcessProfile): readonly string[] {
  return profile === 'skip_permissions'
    ? ANTIGRAVITY_ALLOWED_ARGS.acpSkipPermissions
    : ANTIGRAVITY_ALLOWED_ARGS.acpPlain;
}
