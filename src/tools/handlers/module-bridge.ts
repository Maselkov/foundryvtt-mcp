/**
 * @fileoverview Canvas-only tool handlers, relayed through the companion
 * Foundry module over {@link ModuleBridge} rather than FoundryVTT's own
 * Socket.IO document API — see module-bridge.ts for why.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, sep } from 'node:path';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { FoundryClient } from '../../foundry/client.js';
import type { ModuleBridge } from '../../foundry/module-bridge.js';
import { isRecord } from '../../utils/guards.js';
import { type ActorTargetArgs, resolveActorTarget } from './actor-target.js';
import { createdViaLine, withToolError } from './utils.js';

interface CaptureSceneResult {
  sceneId: string;
  sceneName: string;
  /** Module 0.8.0+: the level the capture shows (FoundryVTT v14). */
  levelId?: string | null;
  levelName?: string | null;
  image: string;
  mimeType: string;
  width: number;
  height: number;
  /** Module 0.9.0+: the canvas view the capture was taken at. */
  view?: { x: number; y: number; zoom: number; requestedZoom: number };
  /** Module 0.9.0+: the scene cells in frame, inclusive. */
  cells?: { fromCol: number; fromRow: number; toCol: number; toRow: number };
  /** Module 0.9.0+: labels are on every labelStep-th column and row. */
  labelStep?: number;
}

export interface CaptureSceneArgs {
  sceneId?: string;
  level?: string;
  area?: { col: number; row: number; width?: number; height?: number };
  center?: { col: number; row: number };
  zoom?: number;
}

function checkCells(
  value: unknown,
  name: string,
  required: readonly string[],
  optional: readonly string[],
): Record<string, number> {
  if (!isRecord(value)) {
    throw new McpError(ErrorCode.InvalidParams, `${name} must be an object`);
  }
  const out: Record<string, number> = {};
  for (const key of [...required, ...optional]) {
    const v = value[key];
    if (v === undefined && optional.includes(key)) {
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      throw new McpError(ErrorCode.InvalidParams, `${name}.${key} must be a number`);
    }
    if ((key === 'width' || key === 'height') && v <= 0) {
      throw new McpError(ErrorCode.InvalidParams, `${name}.${key} must be greater than 0`);
    }
    out[key] = v;
  }
  return out;
}

function isCaptureSceneResult(value: unknown): value is CaptureSceneResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CaptureSceneResult).image === 'string' &&
    typeof (value as CaptureSceneResult).mimeType === 'string'
  );
}

/**
 * Handles capturing a screenshot of a scene, with a grid coordinate overlay
 * for spatial reasoning. By default the scene the headless GM page views
 * (the active one); with `sceneId` and/or `level` (FoundryVTT v14) the
 * module views that scene and level for the capture, on its own client only,
 * then goes back. Requires the companion Foundry module to be installed,
 * enabled, and connected to the bridge; choosing a scene or level needs
 * module 0.8.0 or later.
 */
export async function handleCaptureScene(
  args: CaptureSceneArgs,
  moduleBridge: ModuleBridge | null,
  foundryClient: FoundryClient,
) {
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }
  for (const key of ['sceneId', 'level'] as const) {
    if (args[key] !== undefined && (typeof args[key] !== 'string' || !args[key])) {
      throw new McpError(ErrorCode.InvalidParams, `${key} must be a non-empty string`);
    }
  }
  const framing: Record<string, unknown> = {};
  if (args.area !== undefined) {
    if (args.center !== undefined || args.zoom !== undefined) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Give either area, or center and/or zoom - not both',
      );
    }
    framing.area = checkCells(args.area, 'area', ['col', 'row'], ['width', 'height']);
  }
  if (args.center !== undefined) {
    framing.center = checkCells(args.center, 'center', ['col', 'row'], []);
  }
  if (args.zoom !== undefined) {
    if (typeof args.zoom !== 'number' || !Number.isFinite(args.zoom) || args.zoom <= 0) {
      throw new McpError(ErrorCode.InvalidParams, 'zoom must be a number greater than 0');
    }
    framing.zoom = args.zoom;
  }

  return withToolError('capture scene', async () => {
    const params: { sceneId?: string; levelId?: string } & Record<string, unknown> = {
      ...framing,
    };
    if (args.sceneId) {
      params.sceneId = args.sceneId;
    }
    if (args.level) {
      const sceneId = args.sceneId ?? foundryClient.getScenes().find((s) => s.active)?._id;
      if (!sceneId) {
        throw new McpError(
          ErrorCode.InvalidRequest,
          'No active scene and no sceneId given — pass sceneId with level.',
        );
      }
      params.sceneId = sceneId;
      const [levelId] = foundryClient.resolveLevelIds(sceneId, [args.level]);
      if (levelId) {
        params.levelId = levelId;
      }
    }

    const result = await moduleBridge.send('capture_scene', params);
    if (!isCaptureSceneResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected capture_scene shape',
      );
    }
    // A module before 0.8.0 ignores sceneId/levelId and captures its own view.
    if (
      (params.sceneId && result.sceneId !== params.sceneId) ||
      (params.levelId && result.levelId !== params.levelId)
    ) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `The companion module (${moduleBridge.describeModuleVersion()}) captured the scene it views instead of the one asked for: choosing a scene or level needs module 0.8.0 or later.`,
      );
    }

    // A module before 0.9.0 ignores framing and keeps whatever view it had.
    if (Object.keys(framing).length > 0 && !result.cells) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `The companion module (${moduleBridge.describeModuleVersion()}) ignored the framing: area, center and zoom need module 0.9.0 or later.`,
      );
    }

    const lines = [`📷 **Scene Captured: ${result.sceneName}**`];
    // Every v14 scene has a level; name it only when there is a choice.
    const levelCount =
      foundryClient.getScenes().find((s) => s._id === result.sceneId)?.levels?.length ?? 2;
    if (result.levelName && levelCount > 1) {
      lines.push(`**Level:** ${result.levelName}`);
    }
    lines.push(`**Dimensions:** ${result.width}x${result.height}`);
    if (result.cells) {
      const c = result.cells;
      lines.push(`**In frame:** columns ${c.fromCol}-${c.toCol}, rows ${c.fromRow}-${c.toRow}`);
    }
    if (result.view) {
      const zoom = result.view.zoom;
      let note = `**Zoom:** ${Number(zoom.toFixed(3))}`;
      if (Math.abs(zoom - result.view.requestedZoom) > 0.02 * result.view.requestedZoom) {
        note += ` (asked ${Number(result.view.requestedZoom.toFixed(3))}; Foundry's zoom limits apply)`;
      }
      lines.push(note);
    }
    if (result.labelStep && result.labelStep > 1) {
      lines.push(
        `Grid labels mark one cell in each ${result.labelStep}x${result.labelStep} block - frame a smaller area to label every cell.`,
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: lines.join('\n'),
        },
        {
          type: 'image',
          data: result.image,
          mimeType: result.mimeType,
        },
      ],
    };
  });
}

interface DocumentSchemaResult {
  documentType: string;
  type: string;
  /** Absent from modules before 0.6.0, which only read DataModel schemas. */
  source?: 'datamodel' | 'template';
  fields: Record<string, unknown>;
}

/** What a template-declared schema is, ahead of its JSON. */
const TEMPLATE_SCHEMA_NOTE =
  '_Declared by template.json: no schema, only default values; each type is inferred from its value (`inferred: true`)._\n';

/** The "Schema source:" line: a module before 0.6.0 sends no source and only reads DataModels. */
function schemaSourceLine(source: DocumentSchemaResult['source']): string {
  return `Schema source: ${source === 'template' ? 'template.json (types inferred)' : 'DataModel'}\n`;
}

/**
 * A field description without a `min` or `max` that is not a finite number:
 * an unbounded side arrives as `null` (JSON has no Infinity) and bounds
 * nothing. Sub-fields (`fields`) and array elements (`element`) are cleaned
 * alike; anything else is kept as sent.
 */
function withFiniteBounds(node: unknown): unknown {
  if (!isRecord(node)) {
    return node;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (
      (key === 'min' || key === 'max') &&
      !(typeof value === 'number' && Number.isFinite(value))
    ) {
      continue;
    }
    if (key === 'fields' && isRecord(value)) {
      out.fields = Object.fromEntries(
        Object.entries(value).map(([name, field]) => [name, withFiniteBounds(field)]),
      );
    } else if (key === 'element') {
      out.element = withFiniteBounds(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isDocumentSchemaResult(value: unknown): value is DocumentSchemaResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as DocumentSchemaResult).documentType === 'string' &&
    typeof (value as DocumentSchemaResult).type === 'string' &&
    isRecord((value as DocumentSchemaResult).fields)
  );
}

/**
 * Handles introspecting a game system's real DataModel schema for an Actor
 * or Item type — the exact field names, types, choices, and defaults
 * `create_world_actor`/`create_actor_item`/`create_full_actor` expect,
 * for whichever system is installed. Requires the companion Foundry module.
 */
export async function handleGetDocumentSchema(
  args: { documentType: 'Actor' | 'Item'; type: string },
  moduleBridge: ModuleBridge | null,
) {
  const { documentType, type } = args;

  if (documentType !== 'Actor' && documentType !== 'Item') {
    throw new McpError(ErrorCode.InvalidParams, 'documentType must be "Actor" or "Item"');
  }
  if (!type || typeof type !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'type is required and must be a string');
  }
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('get document schema', async () => {
    const result = await moduleBridge.send('get_document_schema', { documentType, type });
    if (!isDocumentSchemaResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected get_document_schema shape',
      );
    }

    const fields = Object.fromEntries(
      Object.entries(result.fields).map(([name, field]) => [name, withFiniteBounds(field)]),
    );
    return {
      content: [
        {
          type: 'text',
          text: `🧬 **${result.documentType} Schema: ${result.type}**\n${schemaSourceLine(result.source)}${result.source === 'template' ? TEMPLATE_SCHEMA_NOTE : ''}\`\`\`json\n${JSON.stringify(fields, null, 2)}\n\`\`\``,
        },
      ],
    };
  });
}

interface CompendiumContentEntry {
  packId: string;
  packLabel: string;
  documentId: string;
  documentName: string;
  documentType: string;
  matchedIn: 'name' | 'content';
  snippet: string;
}

interface SearchCompendiumContentResult {
  results: CompendiumContentEntry[];
  total: number;
}

function isSearchCompendiumContentResult(value: unknown): value is SearchCompendiumContentResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as SearchCompendiumContentResult).results)
  );
}

export async function handleSearchCompendiumContent(
  args: { query?: string; packType?: string; limit?: number },
  moduleBridge: ModuleBridge | null,
) {
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('search compendium content', async () => {
    const result = await moduleBridge.send('search_compendium_content', args);
    if (!isSearchCompendiumContentResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected search_compendium_content shape',
      );
    }

    if (result.results.length === 0) {
      return {
        content: [
          { type: 'text', text: `📚 **No compendium matches found for "${args.query ?? ''}".**` },
        ],
      };
    }

    const lines = result.results.map((r) => {
      const matchTag = r.matchedIn === 'content' ? ' [content match]' : '';
      const snippetText = r.snippet ? `\n    > "${r.snippet}"` : '';
      return `- **${r.documentName}** (\`${r.documentId}\`) in _${r.packLabel}_ (\`${r.packId}\`)${matchTag}${snippetText}`;
    });

    return {
      content: [
        {
          type: 'text',
          text: `📚 **Compendium Content Matches** (${result.results.length})\n${lines.join('\n')}`,
        },
      ],
    };
  });
}

/** Most characters of document text one reply carries. */
const COMPENDIUM_TEXT_LIMIT = 20_000;

/** Text without HTML tags, entities decoded for the common few, whitespace collapsed. */
export function plainText(html: string): string {
  return html
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * A document's data as `path: value` lines, for any game system: HTML
 * stripped, empty values (null, "", [], {}) left out.
 */
export function dataLines(value: unknown, path = ''): string[] {
  if (value === null || value === undefined) {
    return [];
  }
  if (typeof value === 'string') {
    const text = plainText(value);
    return text ? [`${path}: ${text}`] : [];
  }
  if (typeof value !== 'object') {
    return [`${path}: ${String(value)}`];
  }
  const entries: Array<[string, unknown]> = Array.isArray(value)
    ? value.map((v, i) => [`${path}[${i}]`, v])
    : Object.entries(value).map(([k, v]) => [path ? `${path}.${k}` : k, v]);
  return entries.flatMap(([p, v]) => dataLines(v, p));
}

/**
 * Reads one compendium document (an item's rules text, an actor's stats, a
 * journal's pages) through the companion module, by id or by name.
 */
export async function handleGetCompendiumDocument(
  args: { packId: string; documentId?: string; name?: string; raw?: boolean },
  moduleBridge: ModuleBridge | null,
) {
  const { packId, documentId, name, raw } = args;
  if (!packId || typeof packId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'packId is required (e.g. "world.mech-items")');
  }
  if (!documentId && !name) {
    throw new McpError(ErrorCode.InvalidParams, 'Give documentId or name');
  }
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }
  return withToolError('get compendium document', async () => {
    let doc: Record<string, unknown>;
    let packLabel = packId;
    let documentName = '';
    if (moduleBridge.supports('get_compendium_entry')) {
      const result = await moduleBridge.send('get_compendium_entry', {
        packId,
        ...(documentId ? { documentId } : { name }),
      });
      if (!isRecord(result) || !isRecord(result.document)) {
        throw new Error('The companion module returned an unexpected get_compendium_entry shape');
      }
      doc = result.document;
      packLabel = typeof result.packLabel === 'string' ? result.packLabel : packId;
      documentName = typeof result.documentName === 'string' ? result.documentName : '';
    } else {
      if (!documentId) {
        throw new Error(
          'Finding a compendium entry by name needs companion module 0.12.0; with this one, find its id with search_compendium_content (packType "Item", "Actor", ...) and pass documentId',
        );
      }
      const result = await moduleBridge.send('get_compendium_document', { packId, documentId });
      if (!isRecord(result)) {
        throw new Error(
          'The companion module returned an unexpected get_compendium_document shape',
        );
      }
      doc = result;
    }

    const head = [
      `📖 **${String(doc.name ?? '(unnamed)')}**${typeof doc.type === 'string' ? ` (${doc.type})` : ''}`,
      `**Pack:** ${packLabel} (${packId})${documentName ? `, ${documentName}` : ''}`,
      `**ID:** ${String(doc._id ?? documentId ?? '?')}`,
    ];
    if (typeof doc.img === 'string' && doc.img) {
      head.push(`**Image:** ${doc.img}`);
    }

    let body: string[];
    if (raw) {
      body = ['```json', JSON.stringify(doc, null, 1), '```'];
    } else {
      body = [];
      const pages = Array.isArray(doc.pages) ? doc.pages.filter(isRecord) : [];
      for (const page of pages) {
        const text =
          isRecord(page.text) && typeof page.text.content === 'string'
            ? plainText(page.text.content)
            : '';
        body.push(`### ${String(page.name ?? 'Page')}`, text || '(no text)', '');
      }
      if (isRecord(doc.system)) {
        body.push('**Data:**', ...dataLines(doc.system, 'system'));
      }
      const items = Array.isArray(doc.items) ? doc.items.filter(isRecord) : [];
      if (items.length > 0) {
        body.push(
          '',
          `**Items (${items.length}):** ${items.map((i) => `${String(i.name)} (${String(i.type)})`).join(', ')}`,
        );
      }
      const effects = Array.isArray(doc.effects) ? doc.effects.filter(isRecord) : [];
      if (effects.length > 0) {
        body.push(`**Effects:** ${effects.map((e) => String(e.name)).join(', ')}`);
      }
    }

    let text = [...head, '', ...body].join('\n');
    if (text.length > COMPENDIUM_TEXT_LIMIT) {
      text = `${text.slice(0, COMPENDIUM_TEXT_LIMIT)}\n… (cut at ${COMPENDIUM_TEXT_LIMIT} characters)`;
    }
    return { content: [{ type: 'text', text }] };
  });
}

interface RollAndPostResult {
  formula: string;
  total: number;
  result: string;
}

function isRollAndPostResult(value: unknown): value is RollAndPostResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as RollAndPostResult).formula === 'string' &&
    typeof (value as RollAndPostResult).total === 'number'
  );
}

/**
 * Refuses a tool that changes the world while FOUNDRY_WRITE_ENABLED is off.
 * The module tools never reach `FoundryClient.assertWriteable()`, so they
 * check here, before anything is sent to the module or read from disk.
 */
function assertWritesEnabled(foundryClient: FoundryClient): void {
  if (!foundryClient.isWriteEnabled()) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'Write operations are disabled. Set FOUNDRY_WRITE_ENABLED=true to allow game-state mutation.',
    );
  }
}

export async function handleRollAndPost(
  args: {
    formula: string;
    flavor?: string;
    speakerAlias?: string;
    whisperTo?: string[];
    rollMode?: string;
  },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  const { formula } = args;
  if (!formula || typeof formula !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'formula is required and must be a string');
  }
  assertWritesEnabled(foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('roll and post', async () => {
    const result = await moduleBridge.send('roll_and_post', args);
    if (!isRollAndPostResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected roll_and_post shape',
      );
    }

    return {
      content: [
        {
          type: 'text',
          text: `🎲 **Dice Rolled & Posted to Chat**\n**Formula:** ${result.formula}\n**Total:** ${result.total}${args.flavor ? `\n**Flavor:** ${args.flavor}` : ''}`,
        },
      ],
    };
  });
}

/**
 * Handles importing a compendium Actor (with its embedded items/effects) as
 * a new top-level world Actor — the gap `spawn_token` cannot close on its
 * own, since it requires an actor that already exists in the world.
 *
 * Best-effort on embedded documents: if the system rejects an Actor create
 * carrying `items`/`effects` inline, the actor is recreated without them and
 * each item is seeded individually via `createActorItem`, mirroring
 * `createFullActor`'s per-item error reporting rather than losing the whole
 * import over one bad item.
 */
export async function handleImportCompendiumActor(
  args: { compendiumId: string; actorId: string; folderId?: string; name?: string },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  const { compendiumId, actorId, folderId, name } = args;
  if (!compendiumId || typeof compendiumId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'compendiumId is required and must be a string');
  }
  if (!actorId || typeof actorId !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'actorId is required and must be a string');
  }
  // Before the compendium document is read through the module.
  assertWritesEnabled(foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('import compendium actor', async () => {
    const rawDoc = (await moduleBridge.send('get_compendium_document', {
      packId: compendiumId,
      documentId: actorId,
    })) as Record<string, unknown>;

    if (typeof rawDoc.name !== 'string' || !rawDoc.name) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Compendium document ${compendiumId}/${actorId} has no usable name`,
      );
    }
    if (typeof rawDoc.type !== 'string' || !rawDoc.type) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Compendium document ${compendiumId}/${actorId} has no usable type`,
      );
    }

    const overrides: { name?: string; folder?: string } = {};
    if (name) {
      overrides.name = name;
    }
    if (folderId) {
      overrides.folder = folderId;
    }

    const rawItems = Array.isArray(rawDoc.items) ? rawDoc.items : [];
    const itemErrors: Array<{ name: string; error: string }> = [];
    let seededItems = rawItems.length;
    let fellBack = false;
    const actor = await foundryClient
      .createActorFromData(rawDoc, overrides)
      .catch(async (error) => {
        if (rawItems.length === 0) {
          throw error;
        }
        fellBack = true;
        seededItems = 0;
        return foundryClient.createActorFromData(rawDoc, { ...overrides, includeEmbedded: false });
      });

    if (fellBack) {
      for (const seed of rawItems) {
        const itemRecord =
          typeof seed === 'object' && seed !== null ? { ...(seed as Record<string, unknown>) } : {};
        delete itemRecord._id;
        delete itemRecord._stats;
        const itemName = typeof itemRecord.name === 'string' ? itemRecord.name : 'Unnamed item';
        try {
          await foundryClient.createActorItem(actor._id, { type: 'inline', item: itemRecord });
          seededItems++;
        } catch (itemError) {
          itemErrors.push({
            name: itemName,
            error: itemError instanceof Error ? itemError.message : String(itemError),
          });
        }
      }
    }

    const lines = [
      '📦 **Actor Imported**',
      `**Name:** ${actor.name}`,
      `**ID:** ${actor._id}`,
      `**Source:** compendium ${compendiumId} / ${actorId}`,
      `**Items:** ${seededItems}/${rawItems.length}`,
    ];
    const via = createdViaLine(foundryClient).trim();
    if (via) {
      lines.push(via);
    }
    if (fellBack) {
      lines.push('_The system rejected embedded items on create; items were seeded individually._');
    }
    if (itemErrors.length > 0) {
      lines.push('', '**Item errors:**', ...itemErrors.map((e) => `- ${e.name}: ${e.error}`));
    }

    return { content: [{ type: 'text', text: lines.join('\n') }] };
  });
}

interface SetTargetResult {
  targeted: boolean;
  count: number;
  tokens: string[];
}

function isSetTargetResult(value: unknown): value is SetTargetResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as SetTargetResult).targeted === 'boolean' &&
    typeof (value as SetTargetResult).count === 'number'
  );
}

export async function handleSetTarget(
  args: { tokenIds?: string[]; targeted?: boolean; replace?: boolean },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  assertWritesEnabled(foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('set target', async () => {
    const result = await moduleBridge.send('set_target', args);
    if (!isSetTargetResult(result)) {
      throw new McpError(ErrorCode.InternalError, 'Module returned an unexpected set_target shape');
    }
    const label = result.targeted ? 'Targeted' : 'Un-targeted';
    const tokenList = result.tokens.length > 0 ? ` (${result.tokens.join(', ')})` : '';
    return {
      content: [
        {
          type: 'text',
          text: `🎯 **${label} ${result.count} Token${result.count === 1 ? '' : 's'}**${tokenList}`,
        },
      ],
    };
  });
}

interface GetTargetsResult {
  users: Array<{
    userId: string;
    userName: string;
    tokenIds: string[];
    tokenNames: string[];
  }>;
}

function isGetTargetsResult(value: unknown): value is GetTargetsResult {
  return (
    typeof value === 'object' && value !== null && Array.isArray((value as GetTargetsResult).users)
  );
}

/** Default and largest `maxBytes` of get_actor_stats: the compact JSON it returns. */
export const ACTOR_STATS_DEFAULT_MAX_BYTES = 32_768;
export const ACTOR_STATS_MAX_MAX_BYTES = 65_536;
const ACTOR_STATS_MAX_PATHS = 50;
/** Keys named in a too-large error; the rest are counted. */
const TOO_LARGE_LISTED_KEYS = 15;

interface KeySize {
  key: string;
  bytes: number;
}

function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`;
}

/** The sizes of an object's top-level entries as compact JSON, largest first. */
function topLevelSizes(data: unknown): KeySize[] {
  if (!isRecord(data)) {
    return [];
  }
  return Object.entries(data)
    .map(([key, value]) => ({ key, bytes: Buffer.byteLength(JSON.stringify(value) ?? '') }))
    .sort((a, b) => b.bytes - a.bytes);
}

function isKeySizes(value: unknown): value is KeySize[] {
  return (
    Array.isArray(value) &&
    value.every((v) => isRecord(v) && typeof v.key === 'string' && typeof v.bytes === 'number')
  );
}

/** The error for an answer over maxBytes: its size, its largest keys, and what to do. */
function tooLargeError(bytes: number, maxBytes: number, sizes: KeySize[], byPath: boolean) {
  const listed = sizes
    .slice(0, TOO_LARGE_LISTED_KEYS)
    .map((s) => `${s.key} (${formatBytes(s.bytes)})`)
    .join(', ');
  const more =
    sizes.length > TOO_LARGE_LISTED_KEYS
      ? `, and ${sizes.length - TOO_LARGE_LISTED_KEYS} more`
      : '';
  return new McpError(
    ErrorCode.InvalidRequest,
    `The answer is ${bytes} bytes of JSON, over maxBytes ${maxBytes}. ` +
      `${byPath ? 'Requested paths' : 'Top-level keys of system'}, largest first: ${listed || '(none)'}${more}. ` +
      `Pass paths to read only what you need${byPath ? ' (fewer or deeper ones)' : ''}, e.g. ["${sizes[0]?.key ?? 'key'}"]` +
      (maxBytes < ACTOR_STATS_MAX_MAX_BYTES
        ? `, or raise maxBytes (at most ${ACTOR_STATS_MAX_MAX_BYTES}).`
        : '.'),
  );
}

/**
 * Handles reading one actor's prepared `system` data through the companion
 * module: a world actor by `actorId`, or one token's actor by `sceneId` +
 * `tokenId`. The target is checked against the cache before anything is sent.
 * Returns compact JSON; `paths` narrows it, `maxBytes` bounds it.
 */
export async function handleGetActorStats(
  args: Record<string, unknown>,
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  const { paths } = args;
  if (
    paths !== undefined &&
    (!Array.isArray(paths) ||
      paths.length === 0 ||
      paths.length > ACTOR_STATS_MAX_PATHS ||
      !paths.every((p) => typeof p === 'string' && p.length > 0))
  ) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `paths must be an array of 1 to ${ACTOR_STATS_MAX_PATHS} dot paths into system`,
    );
  }
  const maxBytes = args.maxBytes ?? ACTOR_STATS_DEFAULT_MAX_BYTES;
  if (
    typeof maxBytes !== 'number' ||
    !Number.isInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > ACTOR_STATS_MAX_MAX_BYTES
  ) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `maxBytes must be an integer from 1 to ${ACTOR_STATS_MAX_MAX_BYTES}`,
    );
  }
  const target = resolveActorTarget(args as ActorTargetArgs, foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }
  const moduleTarget =
    target.kind === 'actor'
      ? { actorId: target.actorId }
      : { sceneId: target.sceneId, tokenId: target.tokenId, actorId: target.actorId };

  return withToolError('get actor stats', async () => {
    const answer = await moduleBridge.send('get_actor_stats', {
      targets: [moduleTarget],
      ...(paths === undefined ? {} : { paths }),
      maxBytes,
    });
    const results = isRecord(answer) ? answer.results : undefined;
    const entry = Array.isArray(results) && results.length === 1 ? results[0] : undefined;
    if (!isRecord(answer) || !isRecord(entry)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected get_actor_stats shape',
      );
    }
    if (answer.tooLarge === true) {
      throw tooLargeError(
        typeof answer.bytes === 'number' ? answer.bytes : 0,
        maxBytes,
        isKeySizes(entry.topLevel) ? entry.topLevel : [],
        paths !== undefined,
      );
    }
    if (typeof entry.error === 'string') {
      throw new Error(entry.error);
    }
    const text = JSON.stringify({ ...entry, truncated: answer.truncated === true });
    const bytes = Buffer.byteLength(text);
    if (bytes > maxBytes) {
      throw tooLargeError(
        bytes,
        maxBytes,
        topLevelSizes(paths === undefined ? entry.system : entry.values),
        paths !== undefined,
      );
    }
    return { content: [{ type: 'text', text }] };
  });
}

export async function handleGetTargets(
  _args: Record<string, unknown>,
  moduleBridge: ModuleBridge | null,
) {
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('get targets', async () => {
    const result = await moduleBridge.send('get_targets', {});
    if (!isGetTargetsResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected get_targets shape',
      );
    }
    if (result.users.length === 0) {
      return {
        content: [{ type: 'text', text: '🎯 **No tokens are currently targeted by any user.**' }],
      };
    }
    const lines = result.users.map(
      (u) => `- **${u.userName}** (\`${u.userId}\`): ${u.tokenNames.join(', ') || 'none'}`,
    );
    return {
      content: [{ type: 'text', text: `🎯 **Current Target Selections**\n${lines.join('\n')}` }],
    };
  });
}

interface PingCanvasResult {
  x: number;
  y: number;
  sceneId?: string;
}

function isPingCanvasResult(value: unknown): value is PingCanvasResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as PingCanvasResult).x === 'number' &&
    typeof (value as PingCanvasResult).y === 'number'
  );
}

export async function handlePingCanvas(
  args: { x: number; y: number; sceneId?: string },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  if (typeof args.x !== 'number' || typeof args.y !== 'number') {
    throw new McpError(
      ErrorCode.InvalidParams,
      'x and y coordinates are required and must be numbers',
    );
  }
  assertWritesEnabled(foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('ping canvas', async () => {
    const result = await moduleBridge.send('ping_canvas', args);
    if (!isPingCanvasResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected ping_canvas shape',
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: `📍 **Canvas Pinged at (${result.x}, ${result.y})**${result.sceneId ? ` on scene \`${result.sceneId}\`` : ''}`,
        },
      ],
    };
  });
}

interface SetPauseResult {
  paused: boolean;
}

function isSetPauseResult(value: unknown): value is SetPauseResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as SetPauseResult).paused === 'boolean'
  );
}

export async function handleSetPause(
  args: { paused?: boolean },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  assertWritesEnabled(foundryClient);
  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  return withToolError('set pause', async () => {
    const result = await moduleBridge.send('set_pause', args);
    if (!isSetPauseResult(result)) {
      throw new McpError(ErrorCode.InternalError, 'Module returned an unexpected set_pause shape');
    }
    return {
      content: [
        {
          type: 'text',
          text: result.paused ? '⏸️ **Game Paused**' : '▶️ **Game Resumed**',
        },
      ],
    };
  });
}

interface UploadAssetResult {
  path: string;
}

function isUploadAssetResult(value: unknown): value is UploadAssetResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as UploadAssetResult).path === 'string'
  );
}

/**
 * The media types `upload_asset` accepts, by extension: images, audio and
 * video. No SVG (it can carry script, served from FoundryVTT's origin), and
 * nothing that is not media.
 */
const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
};

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024; // 8 MiB

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

function invalidUpload(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message);
}

/** A folder relative to FoundryVTT's Data storage: no root, drive, scheme or `..`. */
function checkTargetDir(targetDir: string): void {
  if (
    CONTROL_CHARACTERS.test(targetDir) ||
    targetDir.startsWith('/') ||
    targetDir.includes('\\') ||
    targetDir.includes(':')
  ) {
    throw invalidUpload(
      `targetDir must be a folder relative to FoundryVTT's Data storage, such as "assets/maps": ${JSON.stringify(targetDir)}`,
    );
  }
  if (targetDir.split('/').includes('..')) {
    throw invalidUpload(`targetDir must not contain "..": ${JSON.stringify(targetDir)}`);
  }
}

/** A plain file name: no folder, no drive, not hidden. */
function checkFilename(filename: string): void {
  if (CONTROL_CHARACTERS.test(filename) || /[/\\:]/.test(filename) || filename.startsWith('.')) {
    throw invalidUpload(
      `filename must be a plain file name such as "map.png", with no folder, ":" or leading ".": ${JSON.stringify(filename)}`,
    );
  }
}

/**
 * Reads `sourcePath` for an upload: only a regular file inside
 * FOUNDRY_UPLOAD_SOURCE_DIR (links resolved), with `extension`, within the
 * size limit — checked before the file is read.
 */
async function readUploadSource(
  sourcePath: string,
  extension: string,
  sourceDir: string | undefined,
): Promise<Buffer> {
  if (!sourceDir) {
    throw invalidUpload(
      'sourcePath is disabled: set FOUNDRY_UPLOAD_SOURCE_DIR to the folder files may be uploaded from, or send contentBase64 instead.',
    );
  }
  if (extname(sourcePath).toLowerCase() !== extension) {
    throw invalidUpload(
      `The extension of filename (${extension}) must match the source file's: ${sourcePath}`,
    );
  }
  let root: string;
  let file: string;
  try {
    root = await realpath(sourceDir);
  } catch (error) {
    throw invalidUpload(`FOUNDRY_UPLOAD_SOURCE_DIR cannot be read: ${(error as Error).message}`);
  }
  try {
    file = await realpath(sourcePath);
  } catch (error) {
    throw invalidUpload(`sourcePath cannot be read: ${(error as Error).message}`);
  }
  const inside = relative(root, file);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw invalidUpload(`sourcePath is outside FOUNDRY_UPLOAD_SOURCE_DIR (${root}): ${sourcePath}`);
  }
  const info = await stat(file);
  if (!info.isFile()) {
    throw invalidUpload(`sourcePath is not a regular file: ${sourcePath}`);
  }
  if (info.size > MAX_UPLOAD_BYTES) {
    throw invalidUpload(`File size (${info.size} bytes) exceeds the 8 MiB upload limit`);
  }
  return readFile(file);
}

export async function handleUploadAsset(
  args: {
    targetDir: string;
    filename: string;
    contentBase64?: string;
    sourcePath?: string;
    mimeType?: string;
  },
  foundryClient: FoundryClient,
  moduleBridge: ModuleBridge | null,
) {
  const { targetDir, filename, contentBase64, sourcePath } = args;
  if (!targetDir || typeof targetDir !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'targetDir is required and must be a string');
  }
  if (!filename || typeof filename !== 'string') {
    throw new McpError(ErrorCode.InvalidParams, 'filename is required and must be a string');
  }

  const hasBase64 = typeof contentBase64 === 'string' && contentBase64.length > 0;
  const hasSource = typeof sourcePath === 'string' && sourcePath.length > 0;

  if ((!hasBase64 && !hasSource) || (hasBase64 && hasSource)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Exactly one of contentBase64 or sourcePath must be provided',
    );
  }

  // Before anything is read from disk or sent to the module.
  assertWritesEnabled(foundryClient);

  if (!moduleBridge) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'The module bridge is disabled. Set FOUNDRY_MODULE_BRIDGE_ENABLED=true and install the companion Foundry module.',
    );
  }

  checkTargetDir(targetDir);
  checkFilename(filename);
  const extension = extname(filename).toLowerCase();
  const mimeType = MEDIA_TYPES[extension];
  if (!mimeType) {
    throw invalidUpload(
      `filename must end with a media file type (${Object.keys(MEDIA_TYPES).join(', ')}): ${JSON.stringify(filename)}`,
    );
  }
  if (args.mimeType !== undefined && args.mimeType !== mimeType) {
    throw invalidUpload(
      `mimeType ${JSON.stringify(args.mimeType)} does not match ${extension} (${mimeType})`,
    );
  }
  if (hasBase64 && !BASE64.test(contentBase64 ?? '')) {
    throw invalidUpload('contentBase64 is not base64');
  }

  return withToolError('upload asset', async () => {
    let base64Payload: string;

    if (hasSource && sourcePath) {
      const buffer = await readUploadSource(sourcePath, extension, foundryClient.uploadSourceDir());
      // The file may have grown since it was checked.
      if (buffer.byteLength > MAX_UPLOAD_BYTES) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `File size (${buffer.byteLength} bytes) exceeds the 8 MiB upload limit`,
        );
      }
      base64Payload = buffer.toString('base64');
    } else {
      base64Payload = contentBase64 ?? '';
      const estimatedBytes = Math.ceil((base64Payload.length * 3) / 4);
      if (estimatedBytes > MAX_UPLOAD_BYTES) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Estimated payload size (${estimatedBytes} bytes) exceeds the 8 MiB upload limit`,
        );
      }
    }

    const result = await moduleBridge.send('upload_asset', {
      targetDir,
      filename,
      contentBase64: base64Payload,
      mimeType,
    });

    if (!isUploadAssetResult(result)) {
      throw new McpError(
        ErrorCode.InternalError,
        'Module returned an unexpected upload_asset shape',
      );
    }

    return {
      content: [
        {
          type: 'text',
          text: `📤 **Asset Uploaded**\n**Path:** \`${result.path}\`\n**Target Directory:** \`${targetDir}\`\n**Filename:** \`${filename}\`\n_Pass this path directly to create_scene (backgroundSrc), create_tile (src), or create_sound (path)._`,
        },
      ],
    };
  });
}
