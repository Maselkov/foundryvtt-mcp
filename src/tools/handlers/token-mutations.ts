/**
 * @fileoverview Token manipulation mutation tool handlers (FR-019)
 *
 * Provides GM-gated token-control tools that operate on tokens placed on
 * scenes: moving a token to new coordinates, and applying/removing a status
 * condition (ActiveEffect) on the token's actor. All are WRITE operations —
 * they require FOUNDRY_WRITE_ENABLED=true and an active Socket.IO connection
 * (mutations use the core `modifyDocument` protocol), and the connected user
 * needs GM/owner permission.
 */

import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import {
  type FoundryClient,
  pickTokenAppearance,
  type TokenAppearanceInput,
} from '../../foundry/client.js';
import type { ModuleBridge } from '../../foundry/module-bridge.js';
import type { WorldEffect } from '../../foundry/types.js';
import { isRecord } from '../../utils/guards.js';
import { refusalError } from '../../utils/refusal.js';
import { createdViaLine, withToolError } from './utils.js';

/** How apply_status_effect wrote, as its answer says. */
const STATUS_PATH = {
  module: "game system (the system's own status effects, through the companion module)",
  socket: 'socket (an ActiveEffect carrying the status)',
  none: 'none (no change needed)',
} as const;

/** Bounds of apply_status_effect's `createOptions`. */
const CREATE_OPTIONS_MAX_KEYS = 10;
const CREATE_OPTIONS_MAX_BYTES = 1024;
const CREATE_OPTION_KEY = /^[A-Za-z_$][\w$]*$/;

/**
 * Creation options the core sets or reads itself (DatabaseCreateOperation,
 * common/abstract/_types.mjs, and Document.create); `createOptions` may not
 * carry them.
 */
const RESERVED_CREATE_OPTIONS: ReadonlySet<string> = new Set([
  'action',
  'broadcast',
  'controlObject',
  'data',
  'diff',
  'documentName',
  'dryRun',
  'extractedImages',
  'keepEmbeddedIds',
  'keepId',
  'modifiedTime',
  'noHook',
  'pack',
  'parent',
  'parentUuid',
  'recursive',
  'render',
  'renderSheet',
  'temporary',
  '_createData',
  '_result',
]);

/**
 * Checks apply_status_effect's `createOptions`: a plain JSON object of at most
 * {@link CREATE_OPTIONS_MAX_KEYS} keys and {@link CREATE_OPTIONS_MAX_BYTES}
 * bytes, no option the core reserves, and only when applying a status.
 */
function validateCreateOptions(
  value: unknown,
  active: boolean,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  const invalid = (reason: string) =>
    new McpError(ErrorCode.InvalidParams, `createOptions ${reason}`);
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw invalid('must be a JSON object');
  }
  if (!active) {
    throw invalid('only apply when applying a status (active=true)');
  }
  const keys = Object.keys(value);
  if (keys.length > CREATE_OPTIONS_MAX_KEYS) {
    throw invalid(`may hold at most ${CREATE_OPTIONS_MAX_KEYS} keys`);
  }
  const badKey = keys.find((key) => !CREATE_OPTION_KEY.test(key));
  if (badKey !== undefined) {
    throw invalid(`key ${JSON.stringify(badKey)} is not a valid option name`);
  }
  const reserved = keys.filter((key) => RESERVED_CREATE_OPTIONS.has(key));
  if (reserved.length > 0) {
    throw invalid(`may not set the core's own creation options: ${reserved.join(', ')}`);
  }
  if (Buffer.byteLength(JSON.stringify(value)) > CREATE_OPTIONS_MAX_BYTES) {
    throw invalid(`may hold at most ${CREATE_OPTIONS_MAX_BYTES} bytes of JSON`);
  }
  return value;
}

/** Where a token should go: pixel x/y (its top-left corner), or a grid cell. */
type TokenTarget =
  | { x: number; y: number; cell?: undefined }
  | { cell: { col: number; row: number } };

/**
 * Reads x/y or col/row from tool arguments. Throws an InvalidParams error
 * naming `where` when neither pair is complete.
 */
export function readTokenTarget(
  args: { x?: unknown; y?: unknown; col?: unknown; row?: unknown },
  where = '',
): TokenTarget {
  const hasCell = args.col !== undefined || args.row !== undefined;
  if (hasCell) {
    if (!Number.isInteger(args.col) || !Number.isInteger(args.row)) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `${where}col and ${where}row must both be whole numbers (a grid cell)`,
      );
    }
    if (args.x !== undefined || args.y !== undefined) {
      throw new McpError(ErrorCode.InvalidParams, `Give ${where}x/y or ${where}col/row, not both`);
    }
    return { cell: { col: args.col as number, row: args.row as number } };
  }
  if (
    typeof args.x !== 'number' ||
    !Number.isFinite(args.x) ||
    typeof args.y !== 'number' ||
    !Number.isFinite(args.y)
  ) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `Give ${where}x and ${where}y (pixels, the top-left corner) or ${where}col and ${where}row (a grid cell)`,
    );
  }
  return { x: args.x, y: args.y };
}

/** Pixel x/y for a target, for a token already on the scene. */
function placedTokenPoint(
  foundryClient: FoundryClient,
  sceneId: string,
  tokenId: string,
  target: TokenTarget,
): { x: number; y: number } {
  return target.cell
    ? foundryClient.tokenPositionOnCell(sceneId, tokenId, target.cell)
    : { x: target.x, y: target.y };
}

/** "(x, y)", with the cell when one was asked for. */
function describeTarget(target: TokenTarget, at: { x: number; y: number }): string {
  return target.cell
    ? `cell (${target.cell.col}, ${target.cell.row}) at (${at.x}, ${at.y})`
    : `(${at.x}, ${at.y})`;
}

/** Raw token fields we read to resolve its actor and link state. */
interface TokenActorRef {
  actorId?: string;
  actorLink?: boolean;
  name?: string;
}

/**
 * Moves a token to x/y coordinates on its scene (FR-019).
 *
 * The token is resolved from the cached worldData; `sceneId` is optional and
 * only scopes the lookup (the parent scene is derived from the located token).
 */
export async function handleMoveToken(
  args: {
    tokenId: string;
    x?: number;
    y?: number;
    col?: number;
    row?: number;
    sceneId?: string;
    level?: string;
  },
  foundryClient: FoundryClient,
) {
  const { tokenId, sceneId, level } = args;

  if (!tokenId || typeof tokenId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'tokenId is required and must be a string');
  }
  const target = readTokenTarget(args);

  const located = foundryClient.findToken(tokenId, sceneId);
  if (!located) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token not found: ${tokenId}${sceneId ? ` on scene ${sceneId}` : ''}`,
    );
  }

  return withToolError('move token', async () => {
    const tokenName = (located.token as TokenActorRef).name ?? tokenId;
    const { x, y } = placedTokenPoint(foundryClient, located.scene._id, tokenId, target);
    await foundryClient.moveToken(
      located.scene._id,
      tokenId,
      x,
      y,
      level !== undefined ? { level } : {},
    );

    return {
      content: [
        {
          type: 'text',
          text: `🚶 **Token Moved**
**Token:** ${tokenName} (${tokenId})
**Scene:** ${located.scene.name} (${located.scene._id})
**Position:** ${describeTarget(target, { x, y })}${level !== undefined ? `\n**Level:** ${level}` : ''}`,
        },
      ],
    };
  });
}

/**
 * Applies or removes a status condition (ActiveEffect) on a token's actor
 * (FR-019).
 *
 * `active` defaults to `true` (apply). Mirrors `Actor#toggleStatusEffect`:
 * the effect is matched by its `statuses` array, so re-applying an already
 * present condition (or removing an absent one) is a no-op. Linked actors
 * resolve to `Actor.<id>`; unlinked tokens target their synthetic actor at
 * `Scene.<sid>.Token.<tid>.Actor.<aid>`, whose effects are the base actor's
 * merged with the token's delta: removing an inherited status is a delete
 * under the token's ActorDelta, for which FoundryVTT records a tombstone.
 */
export async function handleApplyStatusEffect(
  args: {
    tokenId: string;
    statusId: string;
    active?: boolean;
    sceneId?: string;
    createOptions?: unknown;
  },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null = null,
) {
  const { tokenId, statusId, sceneId } = args;
  const active = args.active ?? true;

  if (!tokenId || typeof tokenId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'tokenId is required and must be a string');
  }
  if (!statusId || typeof statusId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'statusId is required and must be a string');
  }
  const createOptions = validateCreateOptions(args.createOptions, active);

  const located = foundryClient.findToken(tokenId, sceneId);
  if (!located) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token not found: ${tokenId}${sceneId ? ` on scene ${sceneId}` : ''}`,
    );
  }

  const token = located.token as TokenActorRef;
  const actorId = token.actorId;
  if (!actorId) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token ${tokenId} has no associated actor; cannot apply status effects.`,
    );
  }

  // Linked tokens share the world actor; unlinked tokens own a synthetic actor
  // (the per-token delta) that must be addressed through the Scene→Token path.
  const linked = token.actorLink === true;
  const parentActorUuid = linked
    ? `Actor.${actorId}`
    : `Scene.${located.scene._id}.Token.${tokenId}.Actor.${actorId}`;

  // Find an existing effect carrying this status (matches toggleStatusEffect).
  const effects: WorldEffect[] =
    foundryClient.getTokenActorEffects(tokenId, located.scene._id) ?? [];
  const existing = effects.find((e) => e.statuses?.includes(statusId));

  return withToolError('apply status effect', async () => {
    // The module's path when a module announcing it is connected (FoundryCore
    // waited for one on its way): the module decides itself whether the call
    // changes anything. While writes are disabled, the cache decides, below.
    const writeEnabled = foundryClient.isWriteEnabled();
    if (writeEnabled && moduleBridge?.supports('toggle_status_effect')) {
      const outcome = await moduleBridge.send('toggle_status_effect', {
        target: { sceneId: located.scene._id, tokenId, actorId },
        statusId,
        active,
        ...(createOptions ? { createOptions } : {}),
      });
      return statusResult(
        moduleStatusSummary(
          outcome,
          statusId,
          active,
          token.name ?? tokenId,
          createOptions !== undefined,
        ),
        tokenId,
        located.scene,
        statusId,
        active,
        STATUS_PATH.module,
      );
    }

    // createOptions only mean something to the game system's own creation.
    if (createOptions) {
      const reason = !writeEnabled
        ? 'writes are disabled (FOUNDRY_WRITE_ENABLED)'
        : !moduleBridge
          ? 'the module bridge is disabled'
          : moduleBridge.isConnected()
            ? moduleBridge.missingCommandMessage('toggle_status_effect')
            : 'the companion module is not connected';
      throw refusalError(
        ErrorCode.InvalidRequest,
        `createOptions need the game system's path, through the companion module 0.6.0 or later with writes enabled, and it is not available: ${reason}. Nothing was changed.`,
      );
    }

    // The no-op cases are decided from the cache.
    if (active && existing) {
      return statusResult(
        `Status effect '${statusId}' is already active on ${token.name ?? tokenId}.`,
        tokenId,
        located.scene,
        statusId,
        true,
        STATUS_PATH.none,
      );
    }
    if (!active && !existing) {
      return statusResult(
        `Status effect '${statusId}' is not active on ${token.name ?? tokenId}; nothing to remove.`,
        tokenId,
        located.scene,
        statusId,
        false,
        STATUS_PATH.none,
      );
    }

    if (!active && existing) {
      await foundryClient.deleteActorEffect(parentActorUuid, existing._id);
      return statusResult(
        `Removed status effect '${statusId}' (effect ${existing._id}).`,
        tokenId,
        located.scene,
        statusId,
        false,
        STATUS_PATH.socket,
      );
    }
    const effect = await foundryClient.createActorStatusEffect(parentActorUuid, statusId);
    return statusResult(
      `Applied status effect '${statusId}' (effect ${effect._id}).`,
      tokenId,
      located.scene,
      statusId,
      true,
      STATUS_PATH.socket,
    );
  });
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

/**
 * What the module's toggle_status_effect did, as one or two lines: applied or
 * already there (with the earlier-version effects that also carry the
 * status), removed (with their ids), or nothing to remove.
 */
function moduleStatusSummary(
  outcome: unknown,
  statusId: string,
  active: boolean,
  name: string,
  withCreateOptions: boolean,
): string {
  const unexpected = () =>
    new McpError(
      ErrorCode.InternalError,
      'Module returned an unexpected toggle_status_effect shape',
    );
  if (!isRecord(outcome) || outcome.active !== active || typeof outcome.changed !== 'boolean') {
    throw unexpected();
  }
  if (!active) {
    if (!isStringArray(outcome.removed)) {
      throw unexpected();
    }
    return outcome.removed.length > 0
      ? `Removed status effect '${statusId}' (effect${outcome.removed.length > 1 ? 's' : ''} ${outcome.removed.join(', ')}).`
      : `Status effect '${statusId}' is not active on ${name}; nothing to remove.`;
  }
  const { effectId, legacy } = outcome;
  if ((effectId !== null && typeof effectId !== 'string') || !isStringArray(legacy)) {
    throw unexpected();
  }
  const summary = outcome.changed
    ? `Applied status effect '${statusId}' (effect ${effectId}).`
    : effectId
      ? `Status effect '${statusId}' is already active on ${name} (effect ${effectId}).` +
        (withCreateOptions ? ' createOptions were ignored: nothing was created.' : '')
      : `The game system did not create status effect '${statusId}' on ${name}.`;
  return legacy.length > 0
    ? `${summary}\nEffect(s) ${legacy.join(', ')} from an earlier version also carry this status; active=false removes them.`
    : summary;
}

/** Builds the MCP text result for a status-effect mutation. */
function statusResult(
  summary: string,
  tokenId: string,
  scene: { _id: string; name: string },
  statusId: string,
  active: boolean,
  path: string,
) {
  return {
    content: [
      {
        type: 'text' as const,
        text: `${active ? '✨' : '🧹'} **Status Effect ${active ? 'Applied' : 'Removed'}**
**Token:** ${tokenId}
**Scene:** ${scene.name} (${scene._id})
**Status:** ${statusId}
**Path:** ${path}
${summary}`,
      },
    ],
  };
}

/**
 * Places a new token for an existing actor onto a scene.
 *
 * Defaults `sceneId` to the current active scene when omitted.
 */
export async function handleSpawnToken(
  args: {
    actorId: string;
    x?: number;
    y?: number;
    col?: number;
    row?: number;
    sceneId?: string;
    name?: string;
    hidden?: boolean;
    /** Level id or name (FoundryVTT v14); default: the scene's initial level. */
    level?: string;
  } & TokenAppearanceInput,
  foundryClient: FoundryClient,
) {
  const { actorId, name, hidden, level } = args;

  if (!actorId || typeof actorId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'actorId is required and must be a string');
  }
  const target = readTokenTarget(args);

  let resolvedSceneId = args.sceneId;
  if (!resolvedSceneId) {
    const active = foundryClient.getScenes().find((s) => s.active);
    if (!active) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        'No active scene and no sceneId given — pass sceneId explicitly.',
      );
    }
    resolvedSceneId = active._id;
  }
  const sceneId = resolvedSceneId;

  return withToolError('spawn token', async () => {
    const scenes = foundryClient.getScenes();
    const scene = scenes.find((s) => s._id === sceneId);
    const { name: _ignored, ...appearance } = pickTokenAppearance(
      args as unknown as Record<string, unknown>,
    );
    const tokenOptions: {
      name?: string;
      hidden?: boolean;
      level?: string;
      cell?: { col: number; row: number };
    } & TokenAppearanceInput = { ...appearance };
    if (target.cell) {
      tokenOptions.cell = target.cell;
    }
    if (name) {
      tokenOptions.name = name;
    }
    if (level !== undefined) {
      tokenOptions.level = level;
    }
    if (hidden !== undefined) {
      tokenOptions.hidden = hidden;
    }
    const token = await foundryClient.spawnToken(
      sceneId,
      actorId,
      target.cell ? Number.NaN : target.x,
      target.cell ? Number.NaN : target.y,
      tokenOptions,
    );
    const at =
      isRecord(token) && typeof token.x === 'number' && typeof token.y === 'number'
        ? { x: token.x, y: token.y }
        : target.cell
          ? { x: Number.NaN, y: Number.NaN }
          : { x: target.x, y: target.y };
    const tokenId =
      token && typeof token === 'object' && '_id' in token && typeof token._id === 'string'
        ? token._id
        : 'unknown';
    const size =
      isRecord(token) && typeof token.width === 'number' && typeof token.height === 'number'
        ? `\n**Size:** ${token.width}x${token.height} grid spaces`
        : '';

    return {
      content: [
        {
          type: 'text',
          text: `🧙 **Token Spawned**
**Token ID:** ${tokenId}
**Actor:** ${actorId}
**Scene:** ${scene?.name ?? sceneId} (${sceneId})
**Position:** ${describeTarget(target, at)}${size}${level !== undefined ? `\n**Level:** ${level}` : ''}${createdViaLine(foundryClient)}`,
        },
      ],
    };
  });
}

/**
 * Handles removing a token from a scene (does not delete the actor).
 */
export async function handleDeleteToken(
  args: { tokenId: string; sceneId?: string },
  foundryClient: FoundryClient,
) {
  const { tokenId, sceneId } = args;

  if (!tokenId || typeof tokenId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'tokenId is required and must be a string');
  }

  const located = foundryClient.findToken(tokenId, sceneId);
  if (!located) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token not found: ${tokenId}${sceneId ? ` on scene ${sceneId}` : ''}`,
    );
  }

  return withToolError('delete token', async () => {
    const tokenName = (located.token as TokenActorRef).name ?? tokenId;
    await foundryClient.deleteToken(located.scene._id, tokenId);

    return {
      content: [
        {
          type: 'text',
          text: `🧹 **Token Removed**
**Token:** ${tokenName} (${tokenId})
**Scene:** ${located.scene.name} (${located.scene._id})`,
        },
      ],
    };
  });
}

/**
 * Handles moving a token to (x, y), routing around walls and — unless
 * openDoors is false — opening any closed doors the route needs to pass
 * through.
 */
export async function handleMoveTokenPathfind(
  args: {
    tokenId: string;
    x?: number;
    y?: number;
    col?: number;
    row?: number;
    sceneId?: string;
    openDoors?: boolean;
  },
  foundryClient: FoundryClient,
) {
  const { tokenId, sceneId, openDoors } = args;

  if (!tokenId || typeof tokenId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'tokenId is required and must be a string');
  }
  const target = readTokenTarget(args);

  const located = foundryClient.findToken(tokenId, sceneId);
  if (!located) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token not found: ${tokenId}${sceneId ? ` on scene ${sceneId}` : ''}`,
    );
  }

  return withToolError('move token (pathfinding)', async () => {
    const tokenName = (located.token as TokenActorRef).name ?? tokenId;
    const pathOptions: { openDoors?: boolean } = {};
    if (openDoors !== undefined) {
      pathOptions.openDoors = openDoors;
    }
    const { x, y } = placedTokenPoint(foundryClient, located.scene._id, tokenId, target);
    const result = await foundryClient.moveTokenPathfind(
      located.scene._id,
      tokenId,
      x,
      y,
      pathOptions,
    );

    if (result.blocked) {
      return {
        content: [
          {
            type: 'text',
            text: `🚧 **No Route Found**
**Token:** ${tokenName} (${tokenId})
**Scene:** ${located.scene.name} (${located.scene._id})
No path to ${describeTarget(target, { x, y })} avoiding walls${openDoors === false ? '' : ' and closed doors'}.`,
          },
        ],
      };
    }

    const doorsLine =
      result.doorsOpened.length > 0 ? `\n**Doors Opened:** ${result.doorsOpened.join(', ')}` : '';

    return {
      content: [
        {
          type: 'text',
          text: `🚶 **Token Moved (pathfinding)**
**Token:** ${tokenName} (${tokenId})
**Scene:** ${located.scene.name} (${located.scene._id})
**Waypoints:** ${result.path.length}
**Destination:** ${describeTarget(target, { x, y })}${doorsLine}`,
        },
      ],
    };
  });
}

/** One move within a {@link handleMoveTokens} batch. */
interface TokenMoveRequest {
  tokenId: string;
  x?: number;
  y?: number;
  col?: number;
  row?: number;
  sceneId?: string;
  pathfind?: boolean;
  openDoors?: boolean;
  /** FoundryVTT v14 level id or name to move the token to (not with pathfind). */
  level?: string;
}

/**
 * Moves several tokens in a single call — direct (`move_token`) by default,
 * or wall-aware pathfinding (`move_token_pathfind`) per move when
 * `pathfind: true`. Best-effort per move, like `create_full_actor`'s item
 * seeding: one bad move (an unknown tokenId, a blocked route, a rejected
 * write) is reported in the failure list rather than aborting moves that
 * already succeeded.
 *
 * `FOUNDRY_WRITE_ENABLED` is checked once up front so a fully-disabled
 * batch reports one clear error instead of the same "writes disabled"
 * message once per move.
 */
export async function handleMoveTokens(
  args: { moves: TokenMoveRequest[] },
  foundryClient: FoundryClient,
) {
  const { moves } = args;
  if (!Array.isArray(moves) || moves.length === 0) {
    throw new McpError(ErrorCode.InvalidParams, 'moves is required and must be a non-empty array');
  }
  for (const [i, move] of moves.entries()) {
    if (!move || typeof move !== 'object') {
      throw new McpError(ErrorCode.InvalidParams, `moves[${i}] must be an object`);
    }
    if (!move.tokenId || typeof move.tokenId !== 'string') {
      throw new McpError(
        ErrorCode.InvalidParams,
        `moves[${i}].tokenId is required and must be a string`,
      );
    }
    readTokenTarget(move, `moves[${i}].`);
  }
  if (!foundryClient.isWriteEnabled()) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'Write operations are disabled. Set FOUNDRY_WRITE_ENABLED=true to allow game-state mutation.',
    );
  }

  return withToolError('move tokens', async () => {
    const succeeded: string[] = [];
    const failed: string[] = [];

    for (const move of moves) {
      const located = foundryClient.findToken(move.tokenId, move.sceneId);
      if (!located) {
        failed.push(
          `${move.tokenId}: token not found${move.sceneId ? ` on scene ${move.sceneId}` : ''}`,
        );
        continue;
      }
      const tokenName = (located.token as TokenActorRef).name ?? move.tokenId;
      if (move.pathfind && move.level !== undefined) {
        failed.push(
          `${tokenName} (${move.tokenId}): pathfind routes within the token's own level — move to another level without pathfind`,
        );
        continue;
      }
      try {
        const target = readTokenTarget(move);
        const at = placedTokenPoint(foundryClient, located.scene._id, move.tokenId, target);
        const where = describeTarget(target, at);
        if (move.pathfind) {
          const pathOptions: { openDoors?: boolean } = {};
          if (move.openDoors !== undefined) {
            pathOptions.openDoors = move.openDoors;
          }
          const result = await foundryClient.moveTokenPathfind(
            located.scene._id,
            move.tokenId,
            at.x,
            at.y,
            pathOptions,
          );
          if (result.blocked) {
            failed.push(`${tokenName} (${move.tokenId}): no route to ${where}`);
            continue;
          }
          const doorsNote =
            result.doorsOpened.length > 0 ? `, opened ${result.doorsOpened.length} door(s)` : '';
          succeeded.push(
            `${tokenName} (${move.tokenId}) → ${where} via ${result.path.length} waypoint(s)${doorsNote}`,
          );
        } else {
          await foundryClient.moveToken(
            located.scene._id,
            move.tokenId,
            at.x,
            at.y,
            move.level !== undefined ? { level: move.level } : {},
          );
          succeeded.push(
            `${tokenName} (${move.tokenId}) → ${where}${move.level !== undefined ? `, level ${move.level}` : ''}`,
          );
        }
      } catch (error) {
        failed.push(
          `${tokenName} (${move.tokenId}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const lines = [
      `🚶 **Tokens Moved** (${succeeded.length}/${moves.length})`,
      ...succeeded.map((s) => `- ${s}`),
    ];
    if (failed.length > 0) {
      lines.push('', `**Failed (${failed.length}):**`, ...failed.map((f) => `- ${f}`));
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  });
}

/**
 * Updates a token's vision and/or light emission properties.
 */
export async function handleUpdateTokenVision(
  args: {
    tokenId: string;
    sceneId?: string;
    sightEnabled?: boolean;
    sightRange?: number;
    sightAngle?: number;
    visionMode?: string;
    lightDim?: number;
    lightBright?: number;
    lightColor?: string;
    lightAngle?: number;
    lightAnimationType?: string;
  },
  foundryClient: FoundryClient,
) {
  const { tokenId, sceneId } = args;
  if (!tokenId || typeof tokenId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'tokenId is required and must be a string');
  }

  const located = foundryClient.findToken(tokenId, sceneId);
  if (!located) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      `Token not found: ${tokenId}${sceneId ? ` on scene ${sceneId}` : ''}`,
    );
  }

  return withToolError('update token vision', async () => {
    const tokenName = (located.token as TokenActorRef).name ?? tokenId;
    await foundryClient.updateTokenVision(located.scene._id, tokenId, args);

    return {
      content: [
        {
          type: 'text',
          text: `👁️ **Token Vision/Light Updated**\n**Token:** ${tokenName} (${tokenId})\n**Scene:** ${located.scene.name} (${located.scene._id})`,
        },
      ],
    };
  });
}

/** One line per changed token field, from tokenAppearanceData's dot-paths. */
function describeTokenFields(fields: Record<string, unknown>): string {
  const names: Record<string, string> = {
    width: 'Width',
    height: 'Height',
    'texture.src': 'Image',
    'texture.scaleX': 'Scale',
    name: 'Name',
    displayName: 'Name shown',
    displayBars: 'Bars shown',
    disposition: 'Disposition',
    'sight.enabled': 'Vision',
    'sight.range': 'Vision range',
    actorLink: 'Linked to actor',
    lockRotation: 'Rotation locked',
    rotation: 'Rotation',
  };
  const modes: Record<number, string> = {
    0: 'never',
    10: 'when controlled',
    20: 'owner on hover',
    30: 'on hover',
    40: 'to owner',
    50: 'always',
  };
  const dispositions: Record<number, string> = {
    [-2]: 'secret',
    [-1]: 'hostile',
    0: 'neutral',
    1: 'friendly',
  };
  return Object.entries(fields)
    .filter(([k]) => k in names)
    .map(([k, v]) => {
      let shown = String(v);
      if (k === 'displayName' || k === 'displayBars') {
        shown = modes[v as number] ?? shown;
      } else if (k === 'disposition') {
        shown = dispositions[v as number] ?? shown;
      } else if (k === 'texture.scaleX') {
        shown = String(Math.abs(v as number));
      } else if (k === 'rotation') {
        shown = `${v}°`;
      } else if (k === 'width' || k === 'height') {
        shown = `${v} grid space${v === 1 ? '' : 's'}`;
      }
      return `**${names[k]}:** ${shown}`;
    })
    .join('\n');
}

/**
 * Handles changing placed tokens' size, image, name display, disposition
 * or vision.
 */
export async function handleUpdateToken(
  args: { sceneId: string; tokenIds: string[] } & TokenAppearanceInput,
  foundryClient: FoundryClient,
) {
  const { sceneId, tokenIds } = args;
  if (!sceneId || typeof sceneId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'sceneId is required and must be a string');
  }
  if (
    !Array.isArray(tokenIds) ||
    tokenIds.length === 0 ||
    tokenIds.some((t) => typeof t !== 'string')
  ) {
    throw new McpError(ErrorCode.InvalidParams, 'tokenIds must be a non-empty array of token ids');
  }
  return withToolError('update token', async () => {
    const updates = await foundryClient.updateTokens(
      sceneId,
      tokenIds,
      pickTokenAppearance(args as unknown as Record<string, unknown>),
    );
    const scene = foundryClient.getScenes().find((s) => s._id === sceneId);
    const { _id: _first, ...fields } = updates[0] ?? {};
    return {
      content: [
        {
          type: 'text',
          text: `🧍 **Token${updates.length === 1 ? '' : 's'} Updated:** ${updates.length}\n**Scene:** ${scene?.name ?? sceneId} (${sceneId})\n**IDs:** ${updates.map((u) => String(u._id)).join(', ')}\n${describeTokenFields(fields)}`,
        },
      ],
    };
  });
}

/**
 * Handles changing an actor's prototype token, and optionally its tokens
 * already placed.
 */
export async function handleUpdatePrototypeToken(
  args: { actorId: string; actorLink?: boolean; updateTokens?: boolean } & TokenAppearanceInput,
  foundryClient: FoundryClient,
) {
  const { actorId, actorLink, updateTokens } = args;
  if (!actorId || typeof actorId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'actorId is required and must be a string');
  }
  return withToolError('update prototype token', async () => {
    const actorName =
      foundryClient.getWorldData()?.actors.find((a) => a._id === actorId)?.name ?? actorId;
    const input: TokenAppearanceInput & { actorLink?: boolean; updateTokens?: boolean } =
      pickTokenAppearance(args as unknown as Record<string, unknown>);
    if (actorLink !== undefined) {
      input.actorLink = actorLink;
    }
    if (updateTokens !== undefined) {
      input.updateTokens = updateTokens;
    }
    const { fields, placed } = await foundryClient.updatePrototypeToken(actorId, input);
    const lines = [
      '🧍 **Prototype Token Updated**',
      `**Actor:** ${actorName} (${actorId})`,
      describeTokenFields(fields),
    ];
    if (updateTokens) {
      const count = placed.reduce((n, p) => n + p.tokenIds.length, 0);
      lines.push(
        count > 0
          ? `**Placed tokens updated:** ${count} - ${placed.map((p) => `${p.sceneName} (${p.tokenIds.length})`).join(', ')}`
          : '**Placed tokens updated:** none on any scene',
      );
    } else {
      lines.push(
        'Tokens already placed are unchanged; new tokens of this actor use the new settings.',
      );
    }
    return { content: [{ type: 'text', text: lines.join('\n') }] };
  });
}
