/**
 * Pre-commit hygiene guard for Antigravity ACP fixtures.
 *
 * Ensures both fixture directories stay byte-for-byte in sync and never leak
 * local user paths, real tier names/IDs, or user-installed private skills into
 * the public repository.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const RESEARCH_FIXTURES = path.join(REPO_ROOT, 'docs/research/antigravity-acp-poc/fixtures');
const TEST_FIXTURES = path.join(REPO_ROOT, 'src/__tests__/fixtures/antigravity-acp');

const ALLOWED_BUILTIN_COMMANDS = new Set([
  'goal',
  'compact',
  'schedule',
  'browser',
  'plan',
  'grill-me',
  'teamwork',
  'learn',
  'boost',
]);

describe('Antigravity ACP fixture hygiene', () => {
  it('keeps research and test fixture directories byte-for-byte identical', () => {
    const researchFiles = fs.readdirSync(RESEARCH_FIXTURES).sort();
    const testFiles = fs.readdirSync(TEST_FIXTURES).sort();
    assert.deepEqual(testFiles, researchFiles);

    for (const file of researchFiles) {
      const a = fs.readFileSync(path.join(RESEARCH_FIXTURES, file));
      const b = fs.readFileSync(path.join(TEST_FIXTURES, file));
      assert.equal(
        Buffer.compare(a, b),
        0,
        `Fixture mismatch between research and test copies: ${file}`,
      );
    }
  });

  it('redacts local user paths, tier metadata, and private skills across all fixtures', () => {
    const hostHome = os.homedir();
    const dirs = [
      { label: 'research', dir: RESEARCH_FIXTURES },
      { label: 'test', dir: TEST_FIXTURES },
    ];

    for (const { label, dir } of dirs) {
      for (const file of fs.readdirSync(dir).sort()) {
        const fullPath = path.join(dir, file);
        const content = fs.readFileSync(fullPath, 'utf8');

        // 1. No real host home directory or non-placeholder /Users/<name> or /home/<name>.
        if (hostHome && hostHome !== '/Users/USER') {
          assert.equal(
            content.includes(hostHome),
            false,
            `${label}/${file} contains host home directory`,
          );
        }
        const nonPlaceholderUserPath = content.match(/\/(?:Users|home)\/(?!USER\b)[A-Za-z0-9._-]+/);
        assert.equal(
          nonPlaceholderUserPath,
          null,
          `${label}/${file} contains non-redacted user path: ${nonPlaceholderUserPath?.[0]}`,
        );

        // 2. Inspect NDJSON frames for command allowlist and tier redaction.
        if (!file.endsWith('.ndjson')) continue;
        const lines = content.trim().split(/\r?\n/).filter(Boolean);
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
          const row = JSON.parse(lines[lineIdx]) as { frame?: Record<string, unknown> };
          const frame = row.frame;
          if (!frame || typeof frame !== 'object') continue;

          const params = frame.params as Record<string, unknown> | undefined;
          const update = params?.update as Record<string, unknown> | undefined;
          if (update?.sessionUpdate === 'available_commands_update') {
            const cmds = update.availableCommands as Array<{ name?: string }> | undefined;
            assert.ok(Array.isArray(cmds), `${label}/${file}:${lineIdx + 1} missing availableCommands array`);
            for (const cmd of cmds) {
              assert.ok(
                typeof cmd.name === 'string' && ALLOWED_BUILTIN_COMMANDS.has(cmd.name),
                `${label}/${file}:${lineIdx + 1} contains non-builtin command: ${String(cmd.name)}`,
              );
            }
          }

          const result = frame.result as Record<string, unknown> | undefined;
          const meta = result?._meta as Record<string, unknown> | undefined;
          const agyMeta = meta?.antigravity as Record<string, unknown> | undefined;
          const tier = agyMeta?.tier as { name?: string; id?: string } | undefined;
          if (tier && typeof tier === 'object') {
            assert.equal(
              tier.name,
              'REDACTED_TIER_NAME',
              `${label}/${file}:${lineIdx + 1} tier.name must be redacted`,
            );
            assert.equal(
              tier.id,
              'redacted-tier-id',
              `${label}/${file}:${lineIdx + 1} tier.id must be redacted`,
            );
          }
        }
      }
    }
  });
});
