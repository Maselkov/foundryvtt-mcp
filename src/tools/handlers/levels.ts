/**
 * @fileoverview Scene level tool handlers (FoundryVTT v14)
 *
 * A v14 scene is drawn as a stack of Levels (floors), each with its own
 * elevation range and background/foreground images. Tokens stand on one
 * level; walls, regions, drawings, tiles, lights, sounds and notes belong to
 * a set of levels (none = every level). list_levels is a read; the others
 * are WRITE operations (FOUNDRY_WRITE_ENABLED=true, Socket.IO).
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { FoundryClient, LevelInput, SceneLevelSummary } from '../../foundry/client.js';
import { resolveSceneId } from './scenes.js';
import { withToolError } from './utils.js';

/** "0 to 10", "below 0", "everything" — `null` stands for an open end. */
function elevationText(bottom: number | null, top: number | null): string {
  if (bottom === null && top === null) {
    return 'any elevation';
  }
  if (bottom === null) {
    return `up to ${top}`;
  }
  if (top === null) {
    return `${bottom} and up`;
  }
  return `${bottom} to ${top}`;
}

/** One listing line per level, lowest first. */
export function levelLines(levels: SceneLevelSummary[]): string[] {
  const names = new Map(levels.map((l) => [l.id, l.name]));
  return levels.map((l) => {
    const parts = [`elevation ${elevationText(l.bottom, l.top)}`];
    if (l.backgroundSrc) {
      parts.push(`background ${l.backgroundSrc.split('/').pop()}`);
    }
    if (l.foregroundSrc) {
      parts.push(`foreground ${l.foregroundSrc.split('/').pop()}`);
    }
    if (l.visibleLevels.length > 0) {
      parts.push(`shows ${l.visibleLevels.map((id) => names.get(id) ?? id).join(', ')}`);
    }
    return `- **${l.name}** (${l.id}) — ${parts.join(', ')}${l.initial ? ' [initial]' : ''}`;
  });
}

function requireLevelRef(level: unknown): string {
  if (!level || typeof level !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'level is required: a level id or name');
  }
  return level;
}

export async function handleListLevels(args: { sceneId?: string }, foundryClient: FoundryClient) {
  const sceneId = resolveSceneId(args.sceneId, foundryClient);
  return withToolError('list levels', async () => {
    const scene = foundryClient.getScenes().find((s) => s._id === sceneId);
    const levels = foundryClient.listLevels(sceneId);
    if (levels.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `🏢 **No levels on ${scene?.name ?? sceneId}** (scene levels need FoundryVTT v14).`,
          },
        ],
      };
    }
    return {
      content: [
        {
          type: 'text',
          text: `🏢 **Levels on ${scene?.name ?? sceneId}** (${levels.length}, lowest first)\n${levelLines(levels).join('\n')}`,
        },
      ],
    };
  });
}

export async function handleCreateLevel(
  args: LevelInput & { sceneId?: string },
  foundryClient: FoundryClient,
) {
  const { sceneId: requested, ...input } = args;
  if (!input.name || typeof input.name !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'name is required and must be a string');
  }
  const sceneId = resolveSceneId(requested, foundryClient);
  return withToolError('create level', async () => {
    const created = (await foundryClient.createLevel(sceneId, input)) as
      | { _id?: string; elevation?: { bottom?: number | null; top?: number | null } }
      | undefined;
    const scene = foundryClient.getScenes().find((s) => s._id === sceneId);
    return {
      content: [
        {
          type: 'text',
          text: `🏢 **Level Created**\n**Name:** ${input.name}\n**ID:** ${created?._id ?? 'unknown'}\n**Scene:** ${scene?.name ?? sceneId} (${sceneId})\n**Elevation:** ${elevationText(created?.elevation?.bottom ?? null, created?.elevation?.top ?? null)}`,
        },
      ],
    };
  });
}

export async function handleUpdateLevel(
  args: Partial<LevelInput> & { sceneId?: string; level: string; initial?: boolean },
  foundryClient: FoundryClient,
) {
  const { sceneId: requested, level, ...changes } = args;
  const ref = requireLevelRef(level);
  const sceneId = resolveSceneId(requested, foundryClient);
  return withToolError('update level', async () => {
    await foundryClient.updateLevel(sceneId, ref, changes);
    const levels = foundryClient.listLevels(sceneId);
    return {
      content: [
        {
          type: 'text',
          text: `🏢 **Level Updated**\n${levelLines(levels).join('\n')}`,
        },
      ],
    };
  });
}

export async function handleDeleteLevel(
  args: { sceneId?: string; level: string; force?: boolean },
  foundryClient: FoundryClient,
) {
  const ref = requireLevelRef(args.level);
  const sceneId = resolveSceneId(args.sceneId, foundryClient);
  return withToolError('delete level', async () => {
    const name = await foundryClient.deleteLevel(sceneId, ref, { force: args.force === true });
    return {
      content: [{ type: 'text', text: `🗑️ **Level Deleted:** ${name}` }],
    };
  });
}
