import { CommandRefusal } from '../refusal.js';

/**
 * Renders a scene's thumbnail (its initial level's background and visible
 * tiles, as FoundryVTT's own "Generate Thumbnail" does) and saves it.
 *
 * FoundryVTT makes a thumbnail only in the browser that creates or edits a
 * scene; the MCP server writes scenes over the server socket, which skips
 * that step, so this client draws it instead.
 *
 * @param {{ sceneId: string }} params
 */
export async function generateSceneThumbnail(params) {
  const { sceneId } = params;
  if (typeof sceneId !== 'string' || !sceneId) {
    throw new Error('sceneId is required');
  }
  const scene = game.scenes.get(sceneId);
  if (!scene) {
    throw new CommandRefusal('not-found', `Scene ${sceneId} not found`);
  }
  if (game.settings.get('core', 'noCanvas')) {
    throw new CommandRefusal('no-canvas', 'This client has the canvas disabled');
  }

  // Without a background or a visible tile the thumbnail would be blank.
  const background = scene.initialLevel?.background?.src ?? scene.background?.src;
  const tiles = scene.tiles.filter((t) => t.texture?.src && !t.hidden);
  if (!background && !tiles.length) {
    return { sceneId, sceneName: scene.name, thumb: null, reason: 'nothing to draw' };
  }

  const { thumb } = await scene.createThumbnail();
  await scene.update({ thumb }, { diff: false });
  return { sceneId, sceneName: scene.name, thumb: scene.thumb ?? null };
}
