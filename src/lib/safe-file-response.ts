import path from 'node:path';

/**
 * File extensions capable of executing scripts or acting as active documents
 * when opened directly in a browser context.
 */
export const ACTIVE_CONTENT_EXTENSIONS = new Set([
  '.svg',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
  '.js',
  '.mjs',
  '.jsx',
]);

export function isActiveContentExtension(ext: string): boolean {
  return ACTIVE_CONTENT_EXTENSIONS.has(ext.toLowerCase());
}

export function sanitizeContentDispositionFilename(filePath: string): string {
  const base = path.basename(filePath);
  const cleaned = base.replace(/[\r\n"\\]/g, '_').trim();
  return cleaned || 'download';
}

/**
 * Build hardened response headers for serving user/workspace files over local
 * HTTP routes (`/api/uploads`, `/api/files/raw`, `/api/files/serve`,
 * `/api/media/serve`).
 *
 * - Always emits `X-Content-Type-Options: nosniff`.
 * - For active content (`.svg`, `.html`, `.htm`, `.xhtml`, `.xml`, `.js`,
 *   `.mjs`, `.jsx`), forces `Content-Disposition: attachment` and
 *   `Content-Security-Policy: default-src 'none'; sandbox` so top-level
 *   navigation cannot execute scripts in the local origin (`#692`).
 * - Inline `<img>` subresources continue rendering static SVGs normally.
 */
export function buildSafeFileResponseHeaders(
  filePath: string,
  contentType: string,
  extraHeaders: Record<string, string> = {},
  options: { defaultInline?: boolean } = {},
): Record<string, string> {
  const ext = path.extname(filePath).toLowerCase();
  const safeName = sanitizeContentDispositionFilename(filePath);
  const headers: Record<string, string> = {
    ...extraHeaders,
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
  };

  if (isActiveContentExtension(ext)) {
    headers['Content-Security-Policy'] = "default-src 'none'; sandbox";
    headers['Content-Disposition'] = `attachment; filename="${safeName}"`;
  } else if (options.defaultInline) {
    headers['Content-Disposition'] = `inline; filename="${safeName}"`;
  }

  return headers;
}
