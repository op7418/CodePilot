import { NextResponse } from 'next/server';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { detectAllCliTools } from '@/lib/cli-tools-detect';
import { getExpandedPath } from '@/lib/platform';
import { getAllCliToolDescriptions, getAllCustomCliTools } from '@/lib/db';
import { getDisabledCliTools, getRemovedCliTools } from '@/lib/extension-state';
import { deriveCliToolMatrix, type RuntimeInjectionMatrix } from '@/lib/extension-injection-matrix';

const execFileAsync = promisify(execFile);

export const dynamic = 'force-dynamic';

async function detectBrew(): Promise<boolean> {
  try {
    await execFileAsync('/usr/bin/which', ['brew'], {
      timeout: 3000,
      env: { ...process.env, PATH: getExpandedPath() },
    });
    return true;
  } catch {
    return false;
  }
}

export async function GET() {
  try {
    const [{ catalog, extra }, hasBrew] = await Promise.all([
      detectAllCliTools(),
      detectBrew(),
    ]);
    const descriptions = getAllCliToolDescriptions();
    const allCustom = getAllCustomCliTools();
    const disabledSet = getDisabledCliTools();
    const removedSet = getRemovedCliTools();
    // Filter out custom rows that shadow catalog tools (same binary path).
    // These rows exist only to store install metadata for update commands.
    const catalogBinPaths = new Set(catalog.filter(c => c.binPath).map(c => c.binPath!));
    const custom = allCustom.filter(ct => !catalogBinPaths.has(ct.binPath));
    // Hide catalog/extra tools the user explicitly removed from CodePilot
    // (their local OS binaries stay untouched on disk), and return metadata so
    // the UI can offer a one-click Restore action.
    const visibleCatalog = catalog.filter(c => !removedSet.has(c.id.toLowerCase()));
    const visibleExtra = extra.filter(e => !removedSet.has(e.id.toLowerCase()));
    const removedTools: Array<{ id: string; version?: string; binPath?: string }> = [];
    const seenRemoved = new Set<string>();
    for (const item of [...catalog, ...extra]) {
      const key = item.id.toLowerCase();
      if (removedSet.has(key) && !seenRemoved.has(key)) {
        seenRemoved.add(key);
        removedTools.push({
          id: item.id,
          version: item.version ?? undefined,
          binPath: item.binPath ?? undefined,
        });
      }
    }
    for (const removedId of removedSet) {
      if (!seenRemoved.has(removedId)) {
        removedTools.push({ id: removedId });
      }
    }

    const matrices: Record<string, RuntimeInjectionMatrix> = {};
    for (const item of [...visibleCatalog, ...visibleExtra, ...custom]) {
      const idKey = item.id.toLowerCase();
      matrices[item.id] = deriveCliToolMatrix({
        id: item.id,
        enabled: !disabledSet.has(idKey),
      });
    }

    return NextResponse.json({
      tools: visibleCatalog,
      extra: visibleExtra,
      custom,
      descriptions,
      disabledIds: Array.from(disabledSet),
      removedIds: Array.from(removedSet),
      removedTools,
      matrices,
      platform: process.platform,
      hasBrew,
    });
  } catch (error) {
    console.error('[cli-tools/installed] Error:', error);
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Detection failed' },
      { status: 500 }
    );
  }
}
