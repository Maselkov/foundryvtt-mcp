/**
 * @fileoverview Scene thumbnails, drawn by the companion module.
 *
 * FoundryVTT makes a scene's thumbnail only in the browser that creates or
 * edits the scene. The connector writes scenes over the server socket, which
 * skips that step, so the scene directory shows them blank. The companion
 * module (0.10.0+) draws the thumbnail in the headless GM page instead.
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { FoundryClient } from '../../foundry/client.js';
import type { ModuleBridge } from '../../foundry/module-bridge.js';
import { isRecord } from '../../utils/guards.js';
import { logger } from '../../utils/logger.js';
import { resolveSceneId } from './scenes.js';
import { withToolError } from './utils.js';

const COMMAND = 'generate_scene_thumbnail';

/** Changes to one scene within this window are drawn once, after the last. */
export const THUMBNAIL_DEBOUNCE_MS = 1500;

interface ThumbnailResult {
  sceneId: string;
  sceneName?: string;
  thumb: string | null;
  reason?: string;
}

function isThumbnailResult(value: unknown): value is ThumbnailResult {
  return isRecord(value) && typeof value.sceneId === 'string' && 'thumb' in value;
}

/** Per scene: the pending timer, and whether a draw is running or wanted again. */
const scheduled = new Map<
  string,
  { timer: ReturnType<typeof setTimeout> | null; running: boolean; again: boolean }
>();

/**
 * Redraws a scene's thumbnail shortly after the connector changed how the
 * scene looks (created it, resized it, placed or removed a tile). Best effort:
 * nothing happens without a connected module that serves the command, and a
 * failure is only logged. Several changes in a row are drawn once.
 */
export function scheduleSceneThumbnail(
  moduleBridge: ModuleBridge | null | undefined,
  sceneId: string | undefined,
): void {
  if (!sceneId || !moduleBridge?.isConnected() || !moduleBridge.supports(COMMAND)) {
    return;
  }
  const entry = scheduled.get(sceneId) ?? { timer: null, running: false, again: false };
  scheduled.set(sceneId, entry);
  if (entry.timer) {
    clearTimeout(entry.timer);
  }
  entry.timer = setTimeout(() => {
    entry.timer = null;
    if (entry.running) {
      entry.again = true;
      return;
    }
    void draw(moduleBridge, sceneId, entry);
  }, THUMBNAIL_DEBOUNCE_MS);
  entry.timer.unref?.();
}

/**
 * Awaits a tool that changed how a scene looks, then schedules its thumbnail:
 * the scene `args.sceneId` names, or the active one when it names none.
 */
export async function thenThumbnail<T>(
  pending: Promise<T>,
  moduleBridge: ModuleBridge | null | undefined,
  args: Record<string, unknown>,
  foundryClient: FoundryClient,
): Promise<T> {
  const result = await pending;
  const sceneId =
    typeof args.sceneId === 'string' && args.sceneId
      ? args.sceneId
      : foundryClient.getScenes().find((s) => s.active)?._id;
  scheduleSceneThumbnail(moduleBridge, sceneId);
  return result;
}

async function draw(
  moduleBridge: ModuleBridge,
  sceneId: string,
  entry: { timer: ReturnType<typeof setTimeout> | null; running: boolean; again: boolean },
): Promise<void> {
  entry.running = true;
  try {
    if (moduleBridge.isConnected() && moduleBridge.supports(COMMAND)) {
      await moduleBridge.send(COMMAND, { sceneId });
    }
  } catch (error) {
    logger.warn(`Could not draw the thumbnail of scene ${sceneId}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    entry.running = false;
    if (entry.again && !entry.timer) {
      entry.again = false;
      void draw(moduleBridge, sceneId, entry);
    } else if (!entry.timer) {
      scheduled.delete(sceneId);
    }
  }
}

/**
 * Handles drawing a scene's thumbnail now, for scenes made before the
 * connector drew them, or changed in ways it does not notice.
 */
export async function handleGenerateSceneThumbnail(
  args: { sceneId?: string },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  if (!foundryClient.isWriteEnabled()) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'Write operations are disabled. Set FOUNDRY_WRITE_ENABLED=true to enable.',
    );
  }
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }
  const sceneId = resolveSceneId(args.sceneId, foundryClient);

  return withToolError('generate scene thumbnail', async () => {
    const result = await moduleBridge.send(COMMAND, { sceneId });
    if (!isThumbnailResult(result)) {
      throw new McpError(ErrorCode.InternalError, `Module returned an unexpected ${COMMAND} shape`);
    }
    const name = result.sceneName ?? sceneId;
    return {
      content: [
        {
          type: 'text',
          text: result.thumb
            ? `🖼️ **Thumbnail Generated**\n**Scene:** ${name} (${sceneId})\n**Image:** ${result.thumb}`
            : `🖼️ **No Thumbnail**\n**Scene:** ${name} (${sceneId})\nThe scene has no background image and no visible tile to draw.`,
        },
      ],
    };
  });
}
