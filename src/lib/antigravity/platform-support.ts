/**
 * Server-provided platform classification for Antigravity Runtime (Phase 6b).
 *
 * macOS (`darwin`) is the verified platform and shows no beta badge.
 * Windows (`win32`) and Linux (`linux`) show the platform beta notice until
 * verified on real hardware. Unknown / unloaded values return false so the
 * badge never flashes on macOS before the server responds.
 */
export function isAntigravityBetaPlatform(
  platform: string | null | undefined,
): boolean {
  return platform === 'win32' || platform === 'linux';
}
