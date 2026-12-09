/**
 * @fileoverview Actor and token creation through the companion module.
 *
 * Documents created over the server socket never pass through a FoundryVTT
 * client, so the game system's client-side create hooks (`_preCreate`,
 * `_onCreate`) do not run: its prototype-token defaults for new actors, token
 * sizes taken from the actor, and so on. The companion module (0.11.0+)
 * creates them in the headless GM page instead, where they do. Nothing here
 * knows about any game system.
 */

import { isRecord } from '../utils/guards.js';
import type { DocumentCreator, TokenCellPositioner } from './client.js';
import type { ModuleBridge } from './module-bridge.js';

const COMMAND = 'create_documents';

/**
 * A {@link DocumentCreator} that sends `create_documents` to the module the
 * getter returns, or answers `null` (create over the socket) when there is
 * none connected, or it is too old to serve the command.
 */
export function bridgeDocumentCreator(getBridge: () => ModuleBridge | null): DocumentCreator {
  return async (documentName, data, parentUuid) => {
    const bridge = getBridge();
    if (!bridge?.isConnected() || !bridge.supports(COMMAND)) {
      return null;
    }
    const outcome = await bridge.send(COMMAND, {
      documentName,
      data,
      ...(parentUuid ? { parentUuid } : {}),
    });
    if (
      !isRecord(outcome) ||
      !Array.isArray(outcome.created) ||
      !outcome.created.every((d) => isRecord(d) && typeof d._id === 'string')
    ) {
      throw new Error(`The companion module returned an unexpected ${COMMAND} shape`);
    }
    return outcome.created as Array<Record<string, unknown>>;
  };
}

/**
 * A {@link TokenCellPositioner} that asks the companion module (0.12.0+)
 * where a token goes on a cell, or answers `null` when no such module is
 * connected.
 */
export function bridgeTokenCellPositioner(
  getBridge: () => ModuleBridge | null,
): TokenCellPositioner {
  return async (sceneId, cell, token) => {
    const bridge = getBridge();
    if (!bridge?.isConnected() || !bridge.supports('token_cell_position')) {
      return null;
    }
    const outcome = await bridge.send('token_cell_position', { sceneId, ...cell, ...token });
    if (!isRecord(outcome) || typeof outcome.x !== 'number' || typeof outcome.y !== 'number') {
      throw new Error('The companion module returned an unexpected token_cell_position shape');
    }
    return { x: outcome.x, y: outcome.y };
  };
}
