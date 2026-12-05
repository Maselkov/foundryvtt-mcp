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

function addGridOverlay() {
  const gridSize = canvas.scene.grid.size;
  const dims = canvas.scene.dimensions;
  const fontSize = Math.round(gridSize * FONT_SIZE_RATIO);
  const padding = Math.round(gridSize * PADDING_RATIO);

  const overlay = new PIXI.Container();
  overlay.name = 'ompMcpGridOverlay';

  const startGX = Math.floor(dims.sceneX / gridSize);
  const startGY = Math.floor(dims.sceneY / gridSize);
  const endGX = Math.ceil((dims.sceneX + dims.sceneWidth) / gridSize);
  const endGY = Math.ceil((dims.sceneY + dims.sceneHeight) / gridSize);

  const lines = new PIXI.Graphics();
  lines.lineStyle(1, 0xffffff, LINE_ALPHA);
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

  for (let gx = startGX; gx < endGX; gx++) {
    for (let gy = startGY; gy < endGY; gy++) {
      const text = new PIXI.Text(`${gx},${gy}`, style);
      text.x = gx * gridSize + padding;
      text.y = gy * gridSize + padding;
      text.alpha = TEXT_ALPHA;
      overlay.addChild(text);
    }
  }

  canvas.stage.addChild(overlay);
  return overlay;
}

function removeGridOverlay(overlay) {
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
 * @param {{sceneId?: unknown, levelId?: unknown}} [params] - scene and level
 *   (v14) to capture; default: whatever this client views
 * @returns {Promise<{sceneId: string, sceneName: string, levelId: string | null, levelName: string | null, image: string, mimeType: string, width: number, height: number}>}
 */
export async function captureScene(params = {}) {
  if (!canvas?.ready || !canvas.scene) {
    throw new Error('Canvas not ready');
  }

  const restore = await viewForCapture(params);
  try {
    const overlay = addGridOverlay();
    canvas.app.renderer.render(canvas.stage);
    const view = canvas.app.view;
    const dataUrl = view.toDataURL(MIME_TYPE, QUALITY);
    const image = dataUrl.replace(BASE64_PREFIX_PATTERN, '');

    removeGridOverlay(overlay);
    canvas.app.renderer.render(canvas.stage);

    return {
      sceneId: canvas.scene.id,
      sceneName: canvas.scene.name,
      levelId: canvas.level?.id ?? null,
      levelName: canvas.level?.name ?? null,
      image,
      mimeType: MIME_TYPE,
      width: view.width,
      height: view.height,
    };
  } finally {
    await restore();
  }
}
