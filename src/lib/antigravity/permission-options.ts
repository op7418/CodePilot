/**
 * Client-safe ACP permission option filtering for PermissionPrompt.
 *
 * Only `allow_once`, `reject_once`, and `reject_always` have honest round-trip
 * semantics in CodePilot's permission bridge. Unknown or unsupported server
 * option kinds (e.g. a future `allow_always`) MUST be hidden rather than
 * mis-wired to a "deny" click handler.
 */

export interface SupportedAcpPermissionOption {
  readonly optionId: string;
  readonly name: string;
  readonly kind: string;
  readonly decision: 'allow' | 'deny';
}

export function filterSupportedAcpPermissionOptions(
  options: ReadonlyArray<{ optionId: string; name: string; kind: string }> | undefined,
): SupportedAcpPermissionOption[] {
  if (!Array.isArray(options) || options.length === 0) return [];
  const out: SupportedAcpPermissionOption[] = [];
  for (const opt of options) {
    if (!opt || typeof opt.optionId !== 'string' || !opt.optionId) continue;
    if (opt.kind === 'allow_once') {
      out.push({
        optionId: opt.optionId,
        name: opt.name || opt.optionId,
        kind: opt.kind,
        decision: 'allow',
      });
    } else if (opt.kind === 'reject_once' || opt.kind === 'reject_always') {
      out.push({
        optionId: opt.optionId,
        name: opt.name || opt.optionId,
        kind: opt.kind,
        decision: 'deny',
      });
    }
  }
  return out;
}
