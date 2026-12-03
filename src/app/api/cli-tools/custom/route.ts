import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { access, constants, realpath, stat } from 'fs/promises';
import path from 'path';
import { getAllCustomCliTools, createCustomCliTool } from '@/lib/db';
import { validatePrivilegedLocalMutation } from '@/lib/local-request-guard';
import { isTrustedCliBinaryPath } from '@/lib/workspace-path-policy';

const execFileAsync = promisify(execFile);

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const tools = getAllCustomCliTools();
    return NextResponse.json({ tools });
  } catch (error) {
    console.error('[cli-tools/custom] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to list custom tools' },
      { status: 500 }
    );
  }
}

export async function POST(request: Request) {
  const guardError = validatePrivilegedLocalMutation(request);
  if (guardError) {
    return NextResponse.json({ error: guardError.error }, { status: guardError.status });
  }

  try {
    const body = await request.json();
    const { binPath, name } = body as { binPath?: string; name?: string };

    if (!binPath || typeof binPath !== 'string') {
      return NextResponse.json({ error: 'binPath is required' }, { status: 400 });
    }

    // Must be absolute path
    if (!path.isAbsolute(binPath)) {
      return NextResponse.json({ error: 'binPath must be an absolute path' }, { status: 400 });
    }

    // Verify canonical file exists, is a regular file, and is executable
    let realBinPath: string;
    try {
      realBinPath = await realpath(binPath);
      const st = await stat(realBinPath);
      if (!st.isFile()) {
        return NextResponse.json({ error: 'binPath must point to a regular executable file' }, { status: 400 });
      }
      await access(realBinPath, constants.X_OK);
    } catch {
      return NextResponse.json({ error: 'File not found or not executable' }, { status: 400 });
    }

    // Extract version only for binaries inside trusted installation prefixes (#669).
    // Paths outside trusted prefixes are saved without executing them.
    let version: string | null = null;
    if (isTrustedCliBinaryPath(realBinPath)) {
      try {
        const { stdout, stderr } = await execFileAsync(realBinPath, ['--version'], {
          timeout: 5000,
          shell: false,
        });
        const versionText = (stdout || stderr).trim();
        const match = versionText.split('\n')[0]?.match(/(\d+\.\d+[\w.-]*)/);
        version = match ? match[1] : null;
      } catch {
        // Version extraction is optional
      }
    }

    const normalizedBinPath = path.resolve(binPath);
    // Preserve user-supplied symlink path & basename (e.g. ~/.local/bin/claude)
    // so auto-updating versioned binaries don't break saved paths or turn names
    // into version numbers, while validating & probing via realBinPath.
    const binName = path.basename(normalizedBinPath);
    const toolName = name?.trim() || binName;

    const tool = createCustomCliTool({
      name: toolName,
      binPath: normalizedBinPath,
      binName,
      version,
    });

    return NextResponse.json({ tool });
  } catch (error) {
    console.error('[cli-tools/custom] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to add custom tool' },
      { status: 500 }
    );
  }
}
