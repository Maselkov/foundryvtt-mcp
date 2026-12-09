/**
 * @fileoverview Scene mutation tool handler
 *
 * WRITE operation — requires FOUNDRY_WRITE_ENABLED=true and an active
 * Socket.IO connection (mutations use the core `modifyDocument` protocol).
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type {
  FoundryClient,
  LevelInput,
  ResizeSceneInput,
  SceneChanges,
} from '../../foundry/client.js';
import { gridTypeName } from '../../foundry/grid-geometry.js';
import type { ModuleBridge } from '../../foundry/module-bridge.js';
import { levelLines } from './levels.js';
import { scheduleSceneThumbnail } from './scene-thumbnails.js';
import { resolveSceneId } from './scenes.js';
import { deletionNote, withToolError } from './utils.js';

/**
 * Handles creating a new Scene document from a background image on disk.
 */
export async function handleCreateScene(
  args: {
    name: string;
    backgroundSrc: string;
    width?: number;
    height?: number;
    gridSize?: number;
    gridType?: number | string;
    gridDistance?: number;
    gridUnits?: string;
    padding?: number;
    backgroundColor?: string;
    activate?: boolean;
    levels?: LevelInput[];
    initialLevel?: string;
  },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null = null,
) {
  const { name, backgroundSrc, ...options } = args;

  if (!name || typeof name !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'name is required and must be a string');
  }
  if (!backgroundSrc || typeof backgroundSrc !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'backgroundSrc is required and must be a string');
  }

  return withToolError('create scene', async () => {
    /** The new scene's levels, when it was given several. */
    const createdLevels = (id: string | undefined) => {
      if (!id || !options.levels?.length) {
        return '';
      }
      try {
        return `\n**Levels:**\n${levelLines(foundryClient.listLevels(id)).join('\n')}`;
      } catch {
        return '';
      }
    };
    const scene = (await foundryClient.createScene(name, backgroundSrc, options)) as {
      _id?: string;
      width?: number;
      height?: number;
      grid?: { size?: number };
    };
    scheduleSceneThumbnail(moduleBridge, scene._id);
    return {
      content: [
        {
          type: 'text',
          text: `🗺️ **Scene Created**\n**Name:** ${name}\n**ID:** ${scene._id}\n**Dimensions:** ${scene.width} x ${scene.height} pixels\n**Grid:** ${scene.grid?.size}px${options.activate ? '\n**Activated:** Yes' : ''}${createdLevels(scene._id)}`,
        },
      ],
    };
  });
}

/**
 * Handles activating a scene, switching every connected client's canvas to it.
 */
export async function handleSwitchScene(args: { sceneId: string }, foundryClient: FoundryClient) {
  const { sceneId } = args;

  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }

  return withToolError('switch scene', async () => {
    const scenes = foundryClient.getScenes();
    const target = scenes.find((s) => s._id === sceneId);
    const name = target?.name ?? sceneId;

    await foundryClient.switchScene(sceneId);

    return {
      content: [
        {
          type: 'text',
          text: `🗺️ **Scene Activated**
**Scene:** ${name} (${sceneId})
All connected players' canvases now show this scene.`,
        },
      ],
    };
  });
}

/**
 * Handles permanently deleting a Scene document.
 */
export async function handleDeleteScene(args: { sceneId: string }, foundryClient: FoundryClient) {
  const { sceneId } = args;

  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }

  return withToolError('delete scene', async () => {
    const target = foundryClient.getScenes().find((s) => s._id === sceneId);
    const name = target?.name ?? sceneId;
    const note = await foundryClient.deleteScene(sceneId);

    return {
      content: [
        {
          type: 'text',
          text: `🗑️ **Scene Deleted**\n**Scene:** ${name} (${sceneId})${deletionNote(note)}`,
        },
      ],
    };
  });
}

/**
 * Handles setting a scene's darkness level and/or global illumination fields.
 */
export async function handleSetSceneLighting(
  args: {
    sceneId: string;
    darkness?: number;
    globalLight?: boolean;
    globalLightThreshold?: number;
  },
  foundryClient: FoundryClient,
) {
  const { sceneId, darkness, globalLight, globalLightThreshold } = args;

  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }
  if (darkness === undefined && globalLight === undefined && globalLightThreshold === undefined) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'At least one of darkness, globalLight, globalLightThreshold is required',
    );
  }

  return withToolError('set scene lighting', async () => {
    const target = foundryClient.getScenes().find((s) => s._id === sceneId);
    const name = target?.name ?? sceneId;
    const options: { darkness?: number; globalLight?: boolean; globalLightThreshold?: number } = {};
    if (darkness !== undefined) {
      options.darkness = darkness;
    }
    if (globalLight !== undefined) {
      options.globalLight = globalLight;
    }
    if (globalLightThreshold !== undefined) {
      options.globalLightThreshold = globalLightThreshold;
    }
    await foundryClient.setSceneLighting(sceneId, options);

    const changes = [
      darkness !== undefined ? `darkness → ${darkness}` : null,
      globalLight !== undefined ? `globalLight → ${globalLight}` : null,
      globalLightThreshold !== undefined ? `globalLightThreshold → ${globalLightThreshold}` : null,
    ]
      .filter((line): line is string => line !== null)
      .join(', ');

    return {
      content: [
        {
          type: 'text',
          text: `💡 **Scene Lighting Updated**\n**Scene:** ${name} (${sceneId})\n**Changed:** ${changes}`,
        },
      ],
    };
  });
}

/**
 * Handles resetting fog of war exploration for a scene.
 */
export async function handleResetFog(args: { sceneId?: string }, foundryClient: FoundryClient) {
  const sceneId = resolveSceneId(args.sceneId, foundryClient);

  return withToolError('reset fog', async () => {
    const scene = foundryClient.getScenes().find((s) => s._id === sceneId);
    await foundryClient.resetFog(sceneId);

    return {
      content: [
        {
          type: 'text',
          text: `🌫️ **Fog of War Reset Requested**\n**Scene:** ${scene?.name ?? sceneId} (${sceneId})\n_Exploration progress reset sent via socket; verify canvas via capture_scene if needed._`,
        },
      ],
    };
  });
}

/**
 * Handles updating or clearing a scene's weather effect.
 */
export async function handleSetSceneWeather(
  args: { weather: string; sceneId?: string },
  foundryClient: FoundryClient,
) {
  const { weather } = args;
  if (typeof weather !== 'string') {
    throw new McpError(
      ErrorCode.InvalidParams,
      'weather is required and must be a string (empty to clear)',
    );
  }
  const sceneId = resolveSceneId(args.sceneId, foundryClient);

  return withToolError('set scene weather', async () => {
    const target = foundryClient.getScenes().find((s) => s._id === sceneId);
    const name = target?.name ?? sceneId;
    await foundryClient.setSceneWeather(sceneId, weather);

    const label = weather ? `set to "${weather}"` : 'cleared';
    return {
      content: [
        {
          type: 'text',
          text: `🌧️ **Scene Weather Updated**\n**Scene:** ${name} (${sceneId})\n**Weather:** ${label}`,
        },
      ],
    };
  });
}

/**
 * Handles renaming a scene, changing its navigation-bar name or listing, or
 * moving it to another folder.
 */
export async function handleUpdateScene(
  args: { sceneId: string } & SceneChanges,
  foundryClient: FoundryClient,
) {
  const {
    sceneId,
    name,
    navName,
    navigation,
    folder,
    gridType,
    gridSize,
    gridDistance,
    gridUnits,
  } = args;
  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }
  if (
    name === undefined &&
    navName === undefined &&
    navigation === undefined &&
    folder === undefined &&
    gridType === undefined &&
    gridSize === undefined &&
    gridDistance === undefined &&
    gridUnits === undefined
  ) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'At least one of name, navName, navigation, folder, gridType, gridSize, gridDistance, gridUnits is required',
    );
  }

  return withToolError('update scene', async () => {
    // Copy the old name now: the cached scene is updated in place by the change.
    const oldName = foundryClient.getScenes().find((s) => s._id === sceneId)?.name;
    const changes: SceneChanges = {};
    if (name !== undefined) {
      changes.name = name;
    }
    if (navName !== undefined) {
      changes.navName = navName;
    }
    if (navigation !== undefined) {
      changes.navigation = navigation;
    }
    if (folder !== undefined) {
      changes.folder = folder;
    }
    if (gridType !== undefined) {
      changes.gridType = gridType;
    }
    if (gridSize !== undefined) {
      changes.gridSize = gridSize;
    }
    if (gridDistance !== undefined) {
      changes.gridDistance = gridDistance;
    }
    if (gridUnits !== undefined) {
      changes.gridUnits = gridUnits;
    }
    const sent = await foundryClient.updateScene(sceneId, changes);

    const lines = [`✏️ **Scene Updated**`, `**Scene:** ${oldName ?? sceneId} (${sceneId})`];
    if (sent.name !== undefined) {
      lines.push(`**Name:** ${oldName ?? '?'} → ${String(sent.name)}`);
      const others = foundryClient
        .getScenes()
        .filter((s) => s._id !== sceneId && s.name === sent.name);
      if (others.length > 0) {
        lines.push(`Note: ${others.length} other scene(s) already have this name.`);
      }
    }
    if (sent.navName !== undefined) {
      lines.push(
        sent.navName
          ? `**Navigation name:** ${String(sent.navName)}`
          : '**Navigation name:** cleared (the scene name shows)',
      );
    }
    if (sent.navigation !== undefined) {
      lines.push(`**In navigation bar:** ${sent.navigation ? 'yes' : 'no'}`);
    }
    if (sent.folder !== undefined) {
      const folderName =
        sent.folder === null
          ? 'none'
          : (foundryClient.listFolders({ type: 'Scene' }).find((f) => f.id === sent.folder)?.name ??
            String(sent.folder));
      lines.push(`**Folder:** ${folderName}`);
    }
    if (sent.grid !== undefined) {
      const g = sent.grid as Record<string, unknown>;
      const parts: string[] = [];
      if (typeof g.type === 'number') {
        parts.push(gridTypeName(g.type));
      }
      if (g.size !== undefined) {
        parts.push(`${String(g.size)} px cells`);
      }
      if (g.distance !== undefined || g.units !== undefined) {
        parts.push(`${String(g.distance ?? '')} ${String(g.units ?? '')}`.trim() + ' per cell');
      }
      lines.push(`**Grid:** ${parts.join(', ')}`);
      lines.push(
        'Placeables keep their pixel positions: tokens, tiles, walls and regions placed for the old grid may need moving.',
      );
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  });
}

/** Most off-map or skipped entries a resize_scene reply lists by name. */
const RESIZE_LIST_LIMIT = 15;

/**
 * Handles growing or cropping a scene by grid spaces, moving its contents
 * with the map.
 */
export async function handleResizeScene(
  args: { sceneId: string } & ResizeSceneInput,
  foundryClient: FoundryClient,
) {
  const { sceneId, ...input } = args;
  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }
  for (const key of ['shiftContents', 'resetFog'] as const) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') {
      throw new McpError(ErrorCode.InvalidParams, `${key} must be true or false`);
    }
  }

  return withToolError('resize scene', async () => {
    const name = foundryClient.getScenes().find((s) => s._id === sceneId)?.name ?? sceneId;
    const r = await foundryClient.resizeScene(sceneId, input);
    const list = (items: string[]) =>
      items
        .slice(0, RESIZE_LIST_LIMIT)
        .map((i) => `- ${i}`)
        .concat(
          items.length > RESIZE_LIST_LIMIT
            ? [`- …and ${items.length - RESIZE_LIST_LIMIT} more`]
            : [],
        )
        .join('\n');
    const lines = [
      '📐 **Scene Resized**',
      `**Scene:** ${name} (${sceneId})`,
      `**Size:** ${r.oldWidth}x${r.oldHeight} → ${r.width}x${r.height} px`,
    ];
    if (r.dx !== 0 || r.dy !== 0) {
      const counts = Object.entries(r.moved)
        .filter(([, n]) => n > 0)
        .map(([k, n]) => `${n} ${k}`)
        .join(', ');
      lines.push(
        `**Contents moved by:** (${r.dx}, ${r.dy}) px${counts ? ` - ${counts}` : ' - nothing on the scene'}`,
      );
    } else if (input.shiftContents === false) {
      lines.push('**Contents:** left at their old positions (shiftContents false)');
    } else {
      lines.push('**Contents:** no move needed');
    }
    if (r.initialViewShifted) {
      lines.push('**Starting view:** moved with the map');
    }
    if (r.offMap.length > 0) {
      lines.push(`**Now off the map** (${r.offMap.length}, not deleted):\n${list(r.offMap)}`);
    }
    if (r.skipped.length > 0) {
      lines.push(`**Not moved** (${r.skipped.length}):\n${list(r.skipped)}`);
    }
    lines.push(
      r.fogReset
        ? '**Fog of war:** reset'
        : 'Fog of war was not reset; explored areas no longer line up until it is (resetFog or reset_fog).',
    );
    lines.push(
      'Level and background images stretch to the new size: give the map new art of the new size.',
    );
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  });
}
