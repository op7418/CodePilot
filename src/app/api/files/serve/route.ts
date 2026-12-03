import { NextRequest } from 'next/server';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import { getSession } from '@/lib/db';
import { assertRealPathInBase, FileIOError } from '@/lib/files';
import { buildSafeFileResponseHeaders } from '@/lib/safe-file-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MIME_TYPES: Record<string, string> = {
  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  // Video
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.mkv': 'video/x-matroska',
  // Audio
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
};

/**
 * Serve files from a session's working directory.
 * Security: baseDir is derived from the session's DB record, NOT from client input.
 * The client must provide a valid sessionId; the server resolves the working directory.
 */
export async function GET(request: NextRequest) {
  const filePath = request.nextUrl.searchParams.get('path');
  const sessionId = request.nextUrl.searchParams.get('sessionId');

  if (!filePath || !sessionId) {
    return new Response(JSON.stringify({ error: 'path and sessionId parameters are required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Derive baseDir from the session's DB record — never trust client-provided paths
  const session = getSession(sessionId);
  if (!session?.working_directory) {
    return new Response(JSON.stringify({ error: 'Session not found or has no working directory' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const resolvedBase = path.resolve(session.working_directory);

  // Resolve file path relative to session working directory
  const resolved = path.resolve(resolvedBase, filePath);

  // Security: symlink-aware realpath containment within the session's working directory
  let realTarget: string | null;
  try {
    realTarget = await assertRealPathInBase(resolved, resolvedBase);
  } catch (err) {
    const notFound = err instanceof FileIOError && err.code === 'not_found';
    return new Response(JSON.stringify({ error: notFound ? 'File not found' : 'Access denied: path outside working directory' }), {
      status: notFound ? 404 : 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const safePath = realTarget ?? resolved;

  const stat = await fs.stat(safePath);
  const ext = path.extname(safePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  // For large files, stream the response instead of buffering into memory.
  // Small files (≤10 MB) are still read in full for simplicity.
  const MAX_BUFFERED_SIZE = 10 * 1024 * 1024;

  if (stat.size > MAX_BUFFERED_SIZE) {
    const nodeStream = createReadStream(safePath);
    const webStream = new ReadableStream({
      start(controller) {
        nodeStream.on('data', (chunk: Buffer | string) => {
          controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        nodeStream.on('end', () => controller.close());
        nodeStream.on('error', (err) => controller.error(err));
      },
      cancel() {
        nodeStream.destroy();
      },
    });

    return new Response(webStream, {
      headers: buildSafeFileResponseHeaders(safePath, contentType, {
        'Content-Length': String(stat.size),
        'Cache-Control': 'private, max-age=60',
      }),
    });
  }

  const buffer = await fs.readFile(safePath);

  return new Response(buffer, {
    headers: buildSafeFileResponseHeaders(safePath, contentType, {
      'Cache-Control': 'private, max-age=60',
    }),
  });
}
