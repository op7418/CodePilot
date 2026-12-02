/**
 * Antigravity ACP attachment conversion.
 *
 * Verified against real `agy` 1.5.21 capabilities and fixtures:
 *   - `promptCapabilities.image === true`  → `{ type: 'image', mimeType, data }`
 *   - `promptCapabilities.audio === false` → audio attachments are rejected
 *   - `promptCapabilities.embeddedContext === true` → files use
 *     `{ type: 'resource_link', uri: file://..., name, mimeType }` (or embedded
 *     `resource` when only text data without a disk path is present)
 *
 * Compliance invariant: the text block contains ONLY the user's verbatim
 * prompt text — never injects prompts, memory, or CodePilot instructions.
 */

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { FileAttachment } from '@/types';
import type { AcpPromptBlock } from './types';

export class AntigravityUnsupportedAttachmentError extends Error {
  readonly code = 'ANTIGRAVITY_AUDIO_UNSUPPORTED';
  constructor(fileName?: string) {
    super(
      fileName
        ? `Antigravity 运行时不支持音频附件（${fileName}）。`
        : 'Antigravity 运行时不支持音频附件。',
    );
    this.name = 'AntigravityUnsupportedAttachmentError';
  }
}

export function isAudioMimeType(mimeType: string | undefined): boolean {
  return typeof mimeType === 'string' && mimeType.trim().toLowerCase().startsWith('audio/');
}

export function isImageMimeType(mimeType: string | undefined): boolean {
  return typeof mimeType === 'string' && mimeType.trim().toLowerCase().startsWith('image/');
}

function stripDataUrlPrefix(raw: string): string {
  const commaIdx = raw.indexOf(',');
  if (raw.startsWith('data:') && commaIdx >= 0) {
    return raw.slice(commaIdx + 1);
  }
  return raw;
}

/**
 * Convert the user's raw prompt + optional CodePilot file attachments into
 * ACP `session/prompt` content blocks.
 */
export function buildAntigravityPromptBlocks(
  prompt: string,
  files?: readonly FileAttachment[],
): AcpPromptBlock[] {
  const blocks: AcpPromptBlock[] = [];
  if (prompt.length > 0 || !files || files.length === 0) {
    blocks.push({ type: 'text', text: prompt });
  }

  if (!files || files.length === 0) {
    return blocks;
  }

  for (const file of files) {
    const mimeType = (file.type || '').trim() || 'application/octet-stream';
    if (isAudioMimeType(mimeType)) {
      throw new AntigravityUnsupportedAttachmentError(file.name);
    }

    if (isImageMimeType(mimeType)) {
      let base64Data = typeof file.data === 'string' && file.data.length > 0
        ? stripDataUrlPrefix(file.data)
        : '';
      if (!base64Data && file.filePath && fs.existsSync(file.filePath)) {
        base64Data = fs.readFileSync(file.filePath).toString('base64');
      }
      if (base64Data) {
        blocks.push({
          type: 'image',
          mimeType,
          data: base64Data,
        });
        continue;
      }
    }

    const diskPath = file.filePath || file.originPath;
    if (diskPath) {
      blocks.push({
        type: 'resource_link',
        uri: pathToFileURL(diskPath).href,
        name: file.name || diskPath,
        mimeType,
      });
      continue;
    }

    // Fallback for in-memory text attachment with no disk path.
    if (typeof file.data === 'string' && file.data.length > 0) {
      const decodedText = Buffer.from(stripDataUrlPrefix(file.data), 'base64').toString('utf8');
      blocks.push({
        type: 'resource',
        resource: {
          uri: `file:///attachment/${encodeURIComponent(file.name || file.id || 'file.txt')}`,
          mimeType,
          text: decodedText,
        },
      });
    }
  }

  return blocks;
}
