import { CommandRefusal } from '../refusal.js';

/**
 * Where a new token of the given size and shape goes so it sits centred on
 * a grid cell, worked out by FoundryVTT itself. On hex grids a token bigger
 * than one hex has a shape (TOKEN_SHAPES) that decides how it lines up with
 * the hexes, which the connector does not reproduce.
 *
 * @param {{ sceneId: string, col: number, row: number, width: number, height: number, shape?: number }} params
 * @returns {Promise<{ x: number, y: number }>} the token's top-left position
 */
export async function tokenCellPosition(params) {
  const { sceneId, col, row, width, height, shape } = params;
  const scene = game.scenes.get(sceneId);
  if (!scene) {
    throw new CommandRefusal('not-found', `Scene not found: ${sceneId}`);
  }
  for (const [name, value] of Object.entries({ col, row })) {
    if (!Number.isInteger(value)) throw new Error(`${name} must be a whole number`);
  }
  for (const [name, value] of Object.entries({ width, height })) {
    if (typeof value !== 'number' || !(value > 0)) throw new Error(`${name} must be a positive number`);
  }
  const data = { width, height, x: 0, y: 0 };
  if (typeof shape === 'number') data.shape = shape;
  const TokenDocument = getDocumentClass('Token');
  const token = new TokenDocument(data, { parent: scene });
  const center = scene.grid.getCenterPoint({ i: row, j: col });
  // The token's centre relative to its top-left corner
  const pivot = token.getCenterPoint({ x: 0, y: 0 });
  const snapped = token.getSnappedPosition({ x: center.x - pivot.x, y: center.y - pivot.y });
  return { x: Math.round(snapped.x), y: Math.round(snapped.y) };
}
