/**
 * Grid cell geometry for square and hexagonal scenes, in the same
 * coordinates FoundryVTT uses: a cell is `{col, row}`, which is Foundry's
 * grid offset `{j: col, i: row}`, counted from the canvas origin (padding
 * included). Hex maths follows FoundryVTT's `HexagonalGrid` (v12+), so a
 * cell centre here is the point Foundry's `grid.getCenterPoint({i, j})`
 * returns. Gridless scenes are treated as square cells of the grid size.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Cell {
  col: number;
  row: number;
}

/** FoundryVTT's `CONST.GRID_TYPES`. */
export const GRID_TYPES = {
  GRIDLESS: 0,
  SQUARE: 1,
  HEXODDR: 2,
  HEXEVENR: 3,
  HEXODDQ: 4,
  HEXEVENQ: 5,
} as const;

export const GRID_TYPE_NAMES: Record<string, number> = {
  gridless: GRID_TYPES.GRIDLESS,
  square: GRID_TYPES.SQUARE,
  'hex-odd-r': GRID_TYPES.HEXODDR,
  'hex-even-r': GRID_TYPES.HEXEVENR,
  'hex-odd-q': GRID_TYPES.HEXODDQ,
  'hex-even-q': GRID_TYPES.HEXEVENQ,
};

export interface GridSpec {
  type: number;
  /** Pixels: a square's side, or a hex's short diagonal (flat side to flat side) */
  size: number;
}

const SQRT1_3 = Math.sqrt(1 / 3);

/** The grid of a scene record (`scene.grid` as stored in v10+, or the legacy number). */
export function gridOf(scene: unknown): GridSpec {
  const rec = (scene ?? {}) as Record<string, unknown>;
  const grid = rec.grid;
  if (typeof grid === 'number') {
    return { type: GRID_TYPES.SQUARE, size: grid > 0 ? grid : 100 };
  }
  const g = (grid ?? {}) as Record<string, unknown>;
  const size = typeof g.size === 'number' && g.size > 0 ? g.size : 100;
  const type = typeof g.type === 'number' ? g.type : GRID_TYPES.SQUARE;
  return { type, size };
}

export function isHex(g: GridSpec): boolean {
  return g.type >= GRID_TYPES.HEXODDR && g.type <= GRID_TYPES.HEXEVENQ;
}

/** Column-based (flat-topped) hexes; false for row-based (pointy-topped) and square grids. */
export function isColumns(g: GridSpec): boolean {
  return g.type === GRID_TYPES.HEXODDQ || g.type === GRID_TYPES.HEXEVENQ;
}

function isEven(g: GridSpec): boolean {
  return g.type === GRID_TYPES.HEXEVENR || g.type === GRID_TYPES.HEXEVENQ;
}

/** A cell's pixel width and height (a hex's bounding box). */
export function cellSize(g: GridSpec): { sizeX: number; sizeY: number } {
  if (!isHex(g)) {
    return { sizeX: g.size, sizeY: g.size };
  }
  const long = g.size * 2 * SQRT1_3;
  return isColumns(g) ? { sizeX: long, sizeY: g.size } : { sizeX: g.size, sizeY: long };
}

/** Human-readable grid type, as accepted by `GRID_TYPE_NAMES`. */
export function gridTypeName(type: number): string {
  return Object.entries(GRID_TYPE_NAMES).find(([, v]) => v === type)?.[0] ?? `type ${type}`;
}

// ===== Hex cube coordinates (FoundryVTT HexagonalGrid) =====

interface Cube {
  q: number;
  r: number;
  s: number;
}

function offsetToCube(g: GridSpec, { col: j, row: i }: Cell): Cube {
  const sign = isEven(g) ? 1 : -1;
  let q: number;
  let r: number;
  if (isColumns(g)) {
    q = j;
    r = i - ((j + sign * (j & 1)) >> 1);
  } else {
    q = j - ((i + sign * (i & 1)) >> 1);
    r = i;
  }
  return { q, r, s: -q - r };
}

function cubeToOffset(g: GridSpec, { q, r }: Cube): Cell {
  const sign = isEven(g) ? 1 : -1;
  if (isColumns(g)) {
    return { col: q, row: r + ((q + sign * (q & 1)) >> 1) };
  }
  return { col: q + ((r + sign * (r & 1)) >> 1), row: r };
}

function cubeRound({ q, r, s }: Cube): Cube {
  let iq = Math.round(q);
  let ir = Math.round(r);
  let is = Math.round(s);
  const dq = Math.abs(iq - q);
  const dr = Math.abs(ir - r);
  const ds = Math.abs(is - s);
  if (dq > dr && dq > ds) {
    iq = -ir - is;
  } else if (dr > ds) {
    ir = -iq - is;
  } else {
    is = -iq - ir;
  }
  return { q: iq | 0, r: ir | 0, s: is | 0 };
}

function pointToCube(g: GridSpec, { x, y }: Point): Cube {
  const px = x / g.size;
  const py = y / g.size;
  const even = isEven(g) ? 1 : 0;
  let q: number;
  let r: number;
  if (isColumns(g)) {
    q = 2 * SQRT1_3 * px - 2 / 3;
    r = -0.5 * (q + even) + py;
  } else {
    r = 2 * SQRT1_3 * py - 2 / 3;
    q = -0.5 * (r + even) + px;
  }
  return { q, r, s: -q - r };
}

// ===== Cells =====

/** The centre of a cell in canvas pixels (Foundry's `grid.getCenterPoint({i: row, j: col})`). */
export function cellCenter(g: GridSpec, { col: j, row: i }: Cell): Point {
  if (!isHex(g)) {
    return { x: j * g.size + g.size / 2, y: i * g.size + g.size / 2 };
  }
  const even = isEven(g);
  if (isColumns(g)) {
    const parity = (j + 1) % 2 === 0;
    return {
      x: 2 * SQRT1_3 * ((0.75 * j + 0.5) * g.size),
      y: (i + (even === parity ? 0 : 0.5)) * g.size,
    };
  }
  const parity = (i + 1) % 2 === 0;
  return {
    x: (j + (even === parity ? 0 : 0.5)) * g.size,
    y: 2 * SQRT1_3 * ((0.75 * i + 0.5) * g.size),
  };
}

/** The cell containing a canvas point. */
export function cellAt(g: GridSpec, p: Point): Cell {
  if (!isHex(g)) {
    return { col: Math.floor(p.x / g.size), row: Math.floor(p.y / g.size) };
  }
  return cubeToOffset(g, cubeRound(pointToCube(g, p)));
}

/** A cell's corners in canvas pixels, clockwise from the left (hex) or top-left (square). */
export function cellVertices(g: GridSpec, { col: j, row: i }: Cell): Point[] {
  if (!isHex(g)) {
    const x = j * g.size;
    const y = i * g.size;
    return [
      { x, y },
      { x: x + g.size, y },
      { x: x + g.size, y: y + g.size },
      { x, y: y + g.size },
    ];
  }
  const { sizeX, sizeY } = cellSize(g);
  const sx = sizeX / 4;
  const sy = sizeY / 4;
  const even = isEven(g);
  if (isColumns(g)) {
    const x = 3 * j;
    const parity = (j + 1) % 2 === 0;
    const y = 4 * i - (even === parity ? 2 : 0);
    return [
      { x: x * sx, y: (y + 2) * sy },
      { x: (x + 1) * sx, y: y * sy },
      { x: (x + 3) * sx, y: y * sy },
      { x: (x + 4) * sx, y: (y + 2) * sy },
      { x: (x + 3) * sx, y: (y + 4) * sy },
      { x: (x + 1) * sx, y: (y + 4) * sy },
    ];
  }
  const y = 3 * i;
  const parity = (i + 1) % 2 === 0;
  const x = 4 * j - (even === parity ? 2 : 0);
  return [
    { x: (x + 2) * sx, y: y * sy },
    { x: (x + 4) * sx, y: (y + 1) * sy },
    { x: (x + 4) * sx, y: (y + 3) * sy },
    { x: (x + 2) * sx, y: (y + 4) * sy },
    { x: x * sx, y: (y + 3) * sy },
    { x: x * sx, y: (y + 1) * sy },
  ];
}

/** The cells next to a cell: 6 on hex grids, 8 (diagonals included) on square ones. */
export function neighbors(g: GridSpec, cell: Cell): Cell[] {
  if (!isHex(g)) {
    const out: Cell[] = [];
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr || dc) {
          out.push({ col: cell.col + dc, row: cell.row + dr });
        }
      }
    }
    return out;
  }
  const { q, r, s } = offsetToCube(g, cell);
  return [
    { q: q - 1, r, s: s + 1 },
    { q: q - 1, r: r + 1, s },
    { q, r: r - 1, s: s + 1 },
    { q, r: r + 1, s: s - 1 },
    { q: q + 1, r: r - 1, s },
    { q: q + 1, r, s: s - 1 },
  ].map((c) => cubeToOffset(g, c));
}

/** Steps between two cells: hex distance, or Chebyshev distance on square grids. */
export function cellDistance(g: GridSpec, a: Cell, b: Cell): number {
  if (!isHex(g)) {
    return Math.max(Math.abs(a.col - b.col), Math.abs(a.row - b.row));
  }
  const ca = offsetToCube(g, a);
  const cb = offsetToCube(g, b);
  const dq = ca.q - cb.q;
  const dr = ca.r - cb.r;
  return (Math.abs(dq) + Math.abs(dr) + Math.abs(dq + dr)) / 2;
}

/** Cells whose distance from `center` is between `min` and `max` steps, inclusive. */
export function cellsWithin(g: GridSpec, center: Cell, max: number, min = 0): Cell[] {
  const out: Cell[] = [];
  // Offset coordinates drift by at most one column per two rows, so this box holds every candidate
  for (let row = center.row - max - 1; row <= center.row + max + 1; row++) {
    for (let col = center.col - max - 1; col <= center.col + max + 1; col++) {
      const d = cellDistance(g, center, { col, row });
      if (d >= min && d <= max) {
        out.push({ col, row });
      }
    }
  }
  return out;
}

// ===== Scene dimensions =====

/**
 * Where the scene's own rectangle (its background) sits on the canvas, after
 * FoundryVTT adds `padding` around it (`BaseGrid#calculateDimensions`).
 */
export function sceneRect(
  g: GridSpec,
  width: number,
  height: number,
  padding: number,
): { x: number; y: number; width: number; height: number } {
  if (!padding) {
    return { x: 0, y: 0, width, height };
  }
  if (!isHex(g)) {
    return {
      x: Math.ceil(padding * width * (1 / g.size)) * g.size,
      y: Math.ceil(padding * height * (1 / g.size)) * g.size,
      width,
      height,
    };
  }
  const columns = isColumns(g);
  const { sizeX, sizeY } = cellSize(g);
  const strideX = columns ? 0.75 * sizeX : sizeX;
  const strideY = columns ? sizeY : 0.75 * sizeY;
  let x = Math.ceil(padding * width * (1 / strideX)) * strideX;
  let y = Math.ceil(padding * height * (1 / strideY)) * strideY;
  const crossEven = Math.round(columns ? x / strideX : y / strideY) % 2 === 0;
  if (!crossEven) {
    if (columns) {
      y += sizeY / 2;
    } else {
      x += sizeX / 2;
    }
  }
  return { x, y, width, height };
}

/** The cells whose centre lies inside a canvas rectangle, row by row. */
export function cellsInRect(
  g: GridSpec,
  rect: { x: number; y: number; width: number; height: number },
): Cell[] {
  const first = cellAt(g, { x: rect.x, y: rect.y });
  const last = cellAt(g, { x: rect.x + rect.width, y: rect.y + rect.height });
  const out: Cell[] = [];
  for (let row = first.row - 1; row <= last.row + 1; row++) {
    for (let col = first.col - 1; col <= last.col + 1; col++) {
      const c = cellCenter(g, { col, row });
      if (
        c.x >= rect.x &&
        c.x < rect.x + rect.width &&
        c.y >= rect.y &&
        c.y < rect.y + rect.height
      ) {
        out.push({ col, row });
      }
    }
  }
  return out;
}

// ===== Outlines =====

/**
 * The outer edges of a set of cells as pixel segments: every cell side not
 * shared with another cell of the set. Holes in the set get outlined too.
 */
export function cellsOutline(g: GridSpec, cells: Cell[]): Array<[Point, Point]> {
  const key = (p: Point) => `${Math.round(p.x * 100)},${Math.round(p.y * 100)}`;
  const counts = new Map<string, { a: Point; b: Point; n: number }>();
  const seen = new Set<string>();
  for (const cell of cells) {
    const id = `${cell.col},${cell.row}`;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const v = cellVertices(g, cell);
    for (let k = 0; k < v.length; k++) {
      const a = v[k] as Point;
      const b = v[(k + 1) % v.length] as Point;
      const ka = key(a);
      const kb = key(b);
      const edgeKey = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      const entry = counts.get(edgeKey);
      if (entry) {
        entry.n++;
      } else {
        counts.set(edgeKey, { a, b, n: 1 });
      }
    }
  }
  return [...counts.values()].filter((e) => e.n === 1).map((e) => [e.a, e.b]);
}

// ===== Tokens =====

/** A token's footprint in pixels (Foundry's `TokenDocument#getSize`). */
export function tokenPixelSize(
  g: GridSpec,
  width: number,
  height: number,
): { width: number; height: number } {
  const { sizeX, sizeY } = cellSize(g);
  let w = width;
  let h = height;
  if (isHex(g)) {
    if (isColumns(g)) {
      w = 0.75 * Math.floor(w) + 0.5 * (w % 1) + 0.25;
    } else {
      h = 0.75 * Math.floor(h) + 0.5 * (h % 1) + 0.25;
    }
  }
  return { width: w * sizeX, height: h * sizeY };
}

/**
 * The top-left position that puts a token on a cell, worked out here when
 * that's exact: on square grids `cell` is the token's top-left cell; on hex
 * grids, the cell under its centre, for tokens 1 or ½ a cell across. Returns
 * null for bigger hex tokens, whose shape decides where they sit.
 */
export function tokenPositionForCell(
  g: GridSpec,
  cell: Cell,
  width: number,
  height: number,
): Point | null {
  if (!isHex(g)) {
    let x = cell.col;
    let y = cell.row;
    const small = (width === 0.5 && height <= 1) || (width <= 1 && height === 0.5);
    if (small) {
      if (width === 0.5) {
        x += 0.25;
      }
      if (height === 0.5) {
        y += 0.25;
      }
    }
    return { x: x * g.size, y: y * g.size };
  }
  const square = width === height && (width === 1 || width === 0.5);
  if (!square) {
    return null;
  }
  const { sizeX, sizeY } = cellSize(g);
  const c = cellCenter(g, cell);
  return { x: c.x - width * 0.5 * sizeX, y: c.y - height * 0.5 * sizeY };
}

/** The cell a token stands on: under its footprint's centre (hex), or its top-left cell (square). */
export function tokenCell(
  g: GridSpec,
  token: { x: number; y: number; width: number; height: number },
): Cell {
  if (!isHex(g)) {
    return cellAt(g, { x: token.x + g.size / 2, y: token.y + g.size / 2 });
  }
  const px = tokenPixelSize(g, token.width, token.height);
  return cellAt(g, { x: token.x + px.width / 2, y: token.y + px.height / 2 });
}
