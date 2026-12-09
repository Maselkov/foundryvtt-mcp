/**
 * Screenshots a scene (the viewed one, or any scene and v14 level asked for)
 * with a grid coordinate overlay.
 *
 * Ported from alexivenkov/foundry-api-bridge-module (MIT):
 * CaptureSceneHandler.ts + GridOverlay.ts, adapted to plain browser JS.
 */

const MIME_TYPE = 'image/webp';
const QUALITY = 0.8;
const BASE64_PREFIX_PATTERN = /^data:[^;]+;base64,/;
const FONT_SIZE_RATIO = 0.22;
const PADDING_RATIO = 0.05;
const LINE_ALPHA = 0.15;
const TEXT_ALPHA = 0.65;
const STROKE_RATIO = 0.15;
const MIN_STROKE = 2;

/** Smallest on-screen size, in pixels, of a grid label, and of the gap a label needs. */
const MIN_LABEL_PX = 13;
const MIN_LABEL_CELL_PX = 40;
/** Share of the image an `area` or the whole scene fills when framed. */
const FIT_MARGIN = 0.96;

/**
 * Draws grid lines and `col,row` labels over the cells in `visible`. When
 * cells are too small on screen to hold a label each, only every `step`-th
 * column and row is labelled, and labels grow so they stay readable.
 *
 * @param {{fromCol: number, fromRow: number, toCol: number, toRow: number}} visible
 * @param {number} scale - the canvas zoom the capture is taken at
 * @returns {{overlay: PIXI.Container, step: number}}
 */
function addGridOverlay(visible, scale) {
  if (canvas.grid?.isHexagonal) return addHexGridOverlay(visible, scale);
  const gridSize = canvas.scene.grid.size;
  const dims = canvas.scene.dimensions;
  const cellPx = gridSize * scale;
  const step = Math.max(1, Math.ceil(MIN_LABEL_CELL_PX / cellPx));
  const fontSize = Math.min(
    Math.max(Math.round(gridSize * FONT_SIZE_RATIO), Math.ceil(MIN_LABEL_PX / scale)),
    Math.round(gridSize * step * 0.3),
  );
  const padding = Math.round(gridSize * PADDING_RATIO);

  const overlay = new PIXI.Container();
  overlay.name = 'ompMcpGridOverlay';

  const startGX = Math.floor(dims.sceneX / gridSize);
  const startGY = Math.floor(dims.sceneY / gridSize);
  const endGX = Math.ceil((dims.sceneX + dims.sceneWidth) / gridSize);
  const endGY = Math.ceil((dims.sceneY + dims.sceneHeight) / gridSize);

  const lines = new PIXI.Graphics();
  lines.lineStyle(1 / Math.min(scale, 1), 0xffffff, LINE_ALPHA);
  for (let gx = startGX; gx <= endGX; gx++) {
    const x = gx * gridSize;
    lines.moveTo(x, dims.sceneY);
    lines.lineTo(x, dims.sceneY + dims.sceneHeight);
  }
  for (let gy = startGY; gy <= endGY; gy++) {
    const y = gy * gridSize;
    lines.moveTo(dims.sceneX, y);
    lines.lineTo(dims.sceneX + dims.sceneWidth, y);
  }
  overlay.addChild(lines);

  const style = new PIXI.TextStyle({
    fontFamily: 'Arial',
    fontSize,
    fill: 0xffffff,
    stroke: 0x000000,
    strokeThickness: Math.max(MIN_STROKE, Math.round(fontSize * STROKE_RATIO)),
    letterSpacing: 0,
  });

  const fromCol = Math.max(startGX, visible.fromCol);
  const fromRow = Math.max(startGY, visible.fromRow);
  const toCol = Math.min(endGX - 1, visible.toCol);
  const toRow = Math.min(endGY - 1, visible.toRow);
  for (let gx = fromCol; gx <= toCol; gx++) {
    if (gx % step !== 0) continue;
    for (let gy = fromRow; gy <= toRow; gy++) {
      if (gy % step !== 0) continue;
      const text = new PIXI.Text(`${gx},${gy}`, style);
      text.x = gx * gridSize + padding;
      text.y = gy * gridSize + padding;
      text.alpha = TEXT_ALPHA;
      overlay.addChild(text);
    }
  }

  canvas.stage.addChild(overlay);
  return { overlay, step };
}

/**
 * The hex-grid version of addGridOverlay: each hex of the scene outlined,
 * with its `col,row` label at its centre.
 */
function addHexGridOverlay(visible, scale) {
  const grid = canvas.grid;
  const dims = canvas.scene.dimensions;
  const gridSize = grid.size;
  const cellPx = gridSize * scale;
  const step = Math.max(1, Math.ceil(MIN_LABEL_CELL_PX / cellPx));
  const fontSize = Math.min(
    Math.max(Math.round(gridSize * FONT_SIZE_RATIO), Math.ceil(MIN_LABEL_PX / scale)),
    Math.round(gridSize * step * 0.3),
  );

  const overlay = new PIXI.Container();
  overlay.name = 'ompMcpGridOverlay';
  const lines = new PIXI.Graphics();
  lines.lineStyle(1 / Math.min(scale, 1), 0xffffff, LINE_ALPHA);
  const style = new PIXI.TextStyle({
    fontFamily: 'Arial',
    fontSize,
    fill: 0xffffff,
    stroke: 0x000000,
    strokeThickness: Math.max(MIN_STROKE, Math.round(fontSize * STROKE_RATIO)),
    letterSpacing: 0,
  });
  const inScene = ({ x, y }) =>
    x >= dims.sceneX &&
    x < dims.sceneX + dims.sceneWidth &&
    y >= dims.sceneY &&
    y < dims.sceneY + dims.sceneHeight;

  for (let row = visible.fromRow; row <= visible.toRow; row++) {
    for (let col = visible.fromCol; col <= visible.toCol; col++) {
      const center = grid.getCenterPoint({ i: row, j: col });
      if (!inScene(center)) continue;
      const vertices = grid.getVertices({ i: row, j: col });
      lines.drawPolygon(vertices.flatMap((v) => [v.x, v.y]));
      if (col % step !== 0 || row % step !== 0) continue;
      const text = new PIXI.Text(`${col},${row}`, style);
      text.anchor.set(0.5);
      text.x = center.x;
      text.y = center.y;
      text.alpha = TEXT_ALPHA;
      overlay.addChild(text);
    }
  }
  overlay.addChildAt(lines, 0);
  canvas.stage.addChild(overlay);
  return { overlay, step };
}

function finiteNumber(value, name) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${name} must be a number`);
  }
  return value;
}

/**
 * The view (canvas pivot and zoom) a capture asks for:
 * - `area` {col, row, width?, height?}: fit that block of cells;
 * - `center` {col, row} and/or `zoom`: centre on that cell (default: the
 *   scene's centre) at that zoom (default: Foundry's default zoom);
 * - neither: fit the whole scene.
 *
 * @returns {{x: number, y: number, scale: number}}
 */
function requestedView(params) {
  const dims = canvas.dimensions;
  const g = dims.size;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const area = params.area;
  const center = params.center;
  const zoom = finiteNumber(params.zoom, 'zoom');
  if (zoom !== undefined && zoom <= 0) {
    throw new Error('zoom must be greater than 0');
  }

  if (area && typeof area === 'object') {
    const col = finiteNumber(area.col, 'area.col') ?? 0;
    const row = finiteNumber(area.row, 'area.row') ?? 0;
    const width = finiteNumber(area.width, 'area.width') ?? 1;
    const height = finiteNumber(area.height, 'area.height') ?? 1;
    if (width <= 0 || height <= 0) {
      throw new Error('area width and height must be greater than 0');
    }
    if (canvas.grid?.isHexagonal) {
      // Frame the centres of the block's corner hexes, plus one hex around them
      const a = canvas.grid.getCenterPoint({ i: row, j: col });
      const b = canvas.grid.getCenterPoint({ i: row + height - 1, j: col + width - 1 });
      const spanX = Math.abs(b.x - a.x) + canvas.grid.sizeX;
      const spanY = Math.abs(b.y - a.y) + canvas.grid.sizeY;
      return {
        x: (a.x + b.x) / 2,
        y: (a.y + b.y) / 2,
        scale: FIT_MARGIN * Math.min(W / spanX, H / spanY),
      };
    }
    return {
      x: (col + width / 2) * g,
      y: (row + height / 2) * g,
      scale: FIT_MARGIN * Math.min(W / (width * g), H / (height * g)),
    };
  }

  if ((center && typeof center === 'object') || zoom !== undefined) {
    const hasCenter = center && typeof center === 'object';
    const col = hasCenter ? finiteNumber(center.col, 'center.col') : undefined;
    const row = hasCenter ? finiteNumber(center.row, 'center.row') : undefined;
    const cellCenter =
      col !== undefined && row !== undefined && canvas.grid?.isHexagonal
        ? canvas.grid.getCenterPoint({ i: row, j: col })
        : null;
    return {
      x: cellCenter?.x ?? (col !== undefined ? (col + 0.5) * g : dims.sceneX + dims.sceneWidth / 2),
      y: cellCenter?.y ?? (row !== undefined ? (row + 0.5) * g : dims.sceneY + dims.sceneHeight / 2),
      scale: zoom ?? dims.scale.default,
    };
  }

  return {
    x: dims.sceneX + dims.sceneWidth / 2,
    y: dims.sceneY + dims.sceneHeight / 2,
    scale: FIT_MARGIN * Math.min(W / dims.sceneWidth, H / dims.sceneHeight),
  };
}

/** The hex cells a pixel rectangle touches, one cell of margin included. */
function hexCellRange(x0, y0, x1, y1) {
  const corners = [
    canvas.grid.getOffset({ x: x0, y: y0 }),
    canvas.grid.getOffset({ x: x1, y: y0 }),
    canvas.grid.getOffset({ x: x0, y: y1 }),
    canvas.grid.getOffset({ x: x1, y: y1 }),
  ];
  return {
    fromCol: Math.min(...corners.map((o) => o.j)) - 1,
    fromRow: Math.min(...corners.map((o) => o.i)) - 1,
    toCol: Math.max(...corners.map((o) => o.j)) + 1,
    toRow: Math.max(...corners.map((o) => o.i)) + 1,
  };
}

/** The grid cells the current view shows, at least partly. */
function visibleCells() {
  const g = canvas.dimensions.size;
  const scale = canvas.stage.scale.x;
  const halfW = window.innerWidth / (2 * scale);
  const halfH = window.innerHeight / (2 * scale);
  const { x, y } = canvas.stage.pivot;
  if (canvas.grid?.isHexagonal) return hexCellRange(x - halfW, y - halfH, x + halfW, y + halfH);
  return {
    fromCol: Math.floor((x - halfW) / g),
    fromRow: Math.floor((y - halfH) / g),
    toCol: Math.ceil((x + halfW) / g) - 1,
    toRow: Math.ceil((y + halfH) / g) - 1,
  };
}

/** Clips a cell range to the scene's own cells (not its padding). */
function clipToScene(cells) {
  const g = canvas.dimensions.size;
  const d = canvas.dimensions;
  if (canvas.grid?.isHexagonal) {
    const scene = hexCellRange(d.sceneX, d.sceneY, d.sceneX + d.sceneWidth, d.sceneY + d.sceneHeight);
    return {
      fromCol: Math.max(cells.fromCol, scene.fromCol),
      fromRow: Math.max(cells.fromRow, scene.fromRow),
      toCol: Math.min(cells.toCol, scene.toCol),
      toRow: Math.min(cells.toRow, scene.toRow),
    };
  }
  return {
    fromCol: Math.max(cells.fromCol, Math.floor(d.sceneX / g)),
    fromRow: Math.max(cells.fromRow, Math.floor(d.sceneY / g)),
    toCol: Math.min(cells.toCol, Math.ceil((d.sceneX + d.sceneWidth) / g) - 1),
    toRow: Math.min(cells.toRow, Math.ceil((d.sceneY + d.sceneHeight) / g) - 1),
  };
}

function removeGridOverlay({ overlay }) {
  canvas.stage.removeChild(overlay);
  overlay.destroy({ children: true });
}

/**
 * Lets the canvas ticker run `count` frames, so placeables apply their
 * pending refresh (positions, per-level visibility) before a capture. Gives
 * up after `timeoutMs` when the ticker is not running.
 */
function settleFrames(count = 3, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    let left = count;
    const tick = () => {
      left -= 1;
      if (left <= 0) {
        clearTimeout(timer);
        resolve();
      } else {
        canvas.app.ticker.addOnce(tick);
      }
    };
    canvas.app.ticker.addOnce(tick);
  });
}

/**
 * Views `sceneId` (default: the viewed scene) at `levelId` (FoundryVTT v14;
 * default: the level shown) on this client only — players are not moved —
 * and returns a function that restores the previous view.
 *
 * @param {{sceneId?: unknown, levelId?: unknown}} params
 * @returns {Promise<() => Promise<void>>}
 */
async function viewForCapture(params) {
  const sceneId = typeof params.sceneId === 'string' && params.sceneId ? params.sceneId : null;
  const levelId = typeof params.levelId === 'string' && params.levelId ? params.levelId : null;
  const scene = sceneId ? game.scenes.get(sceneId) : canvas.scene;
  if (!scene) {
    throw new Error(sceneId ? `Scene not found: ${sceneId}` : 'No scene is viewed');
  }
  if (levelId && !scene.levels?.get(levelId)) {
    throw new Error(`Scene ${scene.name} has no level ${levelId}`);
  }
  const previous = { scene: canvas.scene, level: canvas.level?.id };
  const sceneChanged = scene.id !== previous.scene?.id;
  const levelChanged = levelId !== null && levelId !== previous.level;
  if (!sceneChanged && !levelChanged) {
    return async () => {};
  }
  await scene.view(levelId ? { level: levelId } : {});
  if (canvas.scene?.id !== scene.id || (levelId && canvas.level?.id !== levelId)) {
    throw new Error('Could not switch the view for the capture (canvas still loading?)');
  }
  await settleFrames();
  return async () => {
    if (previous.scene) {
      await previous.scene.view(previous.level ? { level: previous.level } : {});
    }
  };
}

/**
 * @param {{sceneId?: unknown, levelId?: unknown, area?: unknown, center?: unknown, zoom?: unknown}} [params]
 *   scene and level (v14) to capture, default whatever this client views;
 *   framing (see requestedView), default the whole scene
 * @returns {Promise<{sceneId: string, sceneName: string, levelId: string | null, levelName: string | null, image: string, mimeType: string, width: number, height: number, view: {x: number, y: number, zoom: number, requestedZoom: number}, cells: {fromCol: number, fromRow: number, toCol: number, toRow: number}, labelStep: number}>}
 */
export async function captureScene(params = {}) {
  if (!canvas?.ready || !canvas.scene) {
    throw new Error('Canvas not ready');
  }

  const before = {
    sceneId: canvas.scene.id,
    x: canvas.stage.pivot.x,
    y: canvas.stage.pivot.y,
    scale: canvas.stage.scale.x,
  };
  const restore = await viewForCapture(params);
  try {
    const target = requestedView(params);
    canvas.pan(target);
    await settleFrames();
    const scale = canvas.stage.scale.x;
    const cells = clipToScene(visibleCells());

    const grid = addGridOverlay(cells, scale);
    canvas.app.renderer.render(canvas.stage);
    const view = canvas.app.view;
    const dataUrl = view.toDataURL(MIME_TYPE, QUALITY);
    const image = dataUrl.replace(BASE64_PREFIX_PATTERN, '');

    removeGridOverlay(grid);

    return {
      sceneId: canvas.scene.id,
      sceneName: canvas.scene.name,
      levelId: canvas.level?.id ?? null,
      levelName: canvas.level?.name ?? null,
      image,
      mimeType: MIME_TYPE,
      width: view.width,
      height: view.height,
      view: {
        x: canvas.stage.pivot.x,
        y: canvas.stage.pivot.y,
        zoom: scale,
        requestedZoom: target.scale,
      },
      cells,
      labelStep: grid.step,
    };
  } finally {
    await restore();
    if (canvas.scene?.id === before.sceneId) {
      canvas.pan({ x: before.x, y: before.y, scale: before.scale });
    }
    canvas.app.renderer.render(canvas.stage);
  }
}
