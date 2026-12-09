import { describe, expect, it } from 'vitest';
import {
  type Cell,
  cellAt,
  cellCenter,
  cellDistance,
  cellsInRect,
  cellsOutline,
  cellsWithin,
  cellVertices,
  GRID_TYPES,
  gridOf,
  neighbors,
  sceneRect,
  tokenCell,
  tokenPixelSize,
  tokenPositionForCell,
} from '../grid-geometry.js';

/** Values below come from FoundryVTT 14.371's HexagonalGrid, grid size 100. */
const round = (p: { x: number; y: number }) => ({
  x: Math.round(p.x * 1000) / 1000,
  y: Math.round(p.y * 1000) / 1000,
});
const sortCells = (cells: Cell[]) =>
  cells
    .map((c) => [c.col, c.row])
    .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0));

const HEX = {
  oddR: { type: GRID_TYPES.HEXODDR, size: 100 },
  evenR: { type: GRID_TYPES.HEXEVENR, size: 100 },
  oddQ: { type: GRID_TYPES.HEXODDQ, size: 100 },
  evenQ: { type: GRID_TYPES.HEXEVENQ, size: 100 },
};
const SQUARE = { type: GRID_TYPES.SQUARE, size: 100 };

describe('grid geometry', () => {
  it('reads the grid from a scene, legacy numeric grids included', () => {
    expect(gridOf({ grid: { type: 2, size: 140 } })).toEqual({ type: 2, size: 140 });
    expect(gridOf({ grid: 50 })).toEqual({ type: 1, size: 50 });
    expect(gridOf({})).toEqual({ type: 1, size: 100 });
  });

  it('puts cell centres where FoundryVTT does on all four hex layouts', () => {
    expect(round(cellCenter(HEX.oddR, { col: 0, row: 0 }))).toEqual({ x: 0, y: 57.735 });
    expect(round(cellCenter(HEX.oddR, { col: 4, row: 3 }))).toEqual({ x: 450, y: 317.543 });
    expect(round(cellCenter(HEX.evenR, { col: 0, row: 0 }))).toEqual({ x: 50, y: 57.735 });
    expect(round(cellCenter(HEX.evenR, { col: 4, row: 3 }))).toEqual({ x: 400, y: 317.543 });
    expect(round(cellCenter(HEX.oddQ, { col: 4, row: 3 }))).toEqual({ x: 404.145, y: 300 });
    expect(round(cellCenter(HEX.evenQ, { col: 0, row: 0 }))).toEqual({ x: 57.735, y: 50 });
    expect(round(cellCenter(HEX.evenQ, { col: 4, row: 3 }))).toEqual({ x: 404.145, y: 350 });
    expect(cellCenter(SQUARE, { col: 4, row: 3 })).toEqual({ x: 450, y: 350 });
  });

  it('gives hex corners as FoundryVTT does', () => {
    expect(cellVertices(HEX.oddR, { col: 4, row: 3 }).map(round)).toEqual([
      { x: 450, y: 259.808 },
      { x: 500, y: 288.675 },
      { x: 500, y: 346.41 },
      { x: 450, y: 375.278 },
      { x: 400, y: 346.41 },
      { x: 400, y: 288.675 },
    ]);
    expect(cellVertices(HEX.oddQ, { col: 4, row: 3 }).map(round)).toEqual([
      { x: 346.41, y: 300 },
      { x: 375.278, y: 250 },
      { x: 433.013, y: 250 },
      { x: 461.88, y: 300 },
      { x: 433.013, y: 350 },
      { x: 375.278, y: 350 },
    ]);
  });

  it('finds the six neighbours of a hex, and eight of a square', () => {
    expect(sortCells(neighbors(HEX.oddR, { col: 4, row: 3 }))).toEqual([
      [3, 3],
      [4, 2],
      [4, 4],
      [5, 2],
      [5, 3],
      [5, 4],
    ]);
    expect(sortCells(neighbors(HEX.evenQ, { col: 4, row: 3 }))).toEqual([
      [3, 3],
      [3, 4],
      [4, 2],
      [4, 4],
      [5, 3],
      [5, 4],
    ]);
    expect(neighbors(SQUARE, { col: 4, row: 3 })).toHaveLength(8);
  });

  it('finds the cell under a point, the inverse of cellCenter', () => {
    for (const grid of [...Object.values(HEX), SQUARE]) {
      for (const cell of [
        { col: 0, row: 0 },
        { col: 4, row: 3 },
        { col: 7, row: 8 },
      ]) {
        const c = cellCenter(grid, cell);
        expect(cellAt(grid, { x: c.x + 20, y: c.y - 20 })).toEqual(cell);
      }
    }
  });

  it('counts steps between hexes, and rings of hexes', () => {
    expect(cellDistance(HEX.oddR, { col: 4, row: 3 }, { col: 4, row: 3 })).toBe(0);
    for (const n of neighbors(HEX.oddR, { col: 4, row: 3 })) {
      expect(cellDistance(HEX.oddR, { col: 4, row: 3 }, n)).toBe(1);
    }
    // 1 + 6 + 12 + 18 hexes within 3 steps; the ring at exactly 3 has 18
    expect(cellsWithin(HEX.oddQ, { col: 5, row: 5 }, 3)).toHaveLength(37);
    expect(cellsWithin(HEX.oddQ, { col: 5, row: 5 }, 3, 3)).toHaveLength(18);
    expect(cellsWithin(SQUARE, { col: 5, row: 5 }, 1)).toHaveLength(9);
  });

  it("places the scene inside its padding as FoundryVTT's calculateDimensions does", () => {
    expect(round(sceneRect(HEX.oddR, 1500, 1000, 0.25))).toMatchObject({ x: 450, y: 259.808 });
    expect(round(sceneRect(HEX.oddQ, 1500, 1000, 0.25))).toMatchObject({ x: 433.013, y: 350 });
    expect(sceneRect(SQUARE, 1000, 1000, 0.25)).toEqual({
      x: 300,
      y: 300,
      width: 1000,
      height: 1000,
    });
    expect(sceneRect(HEX.oddR, 1000, 800, 0)).toEqual({ x: 0, y: 0, width: 1000, height: 800 });
  });

  it('lists the cells whose centre is inside a rectangle', () => {
    expect(cellsInRect(SQUARE, { x: 0, y: 0, width: 300, height: 200 })).toHaveLength(6);
    const hexes = cellsInRect(HEX.oddR, { x: 0, y: 0, width: 300, height: 300 });
    for (const cell of hexes) {
      const c = cellCenter(HEX.oddR, cell);
      expect(c.x >= 0 && c.x < 300 && c.y >= 0 && c.y < 300).toBe(true);
    }
    expect(hexes.length).toBeGreaterThan(6);
  });

  it('outlines a group of cells along its outer edges only', () => {
    expect(cellsOutline(HEX.oddR, [{ col: 4, row: 3 }])).toHaveLength(6);
    // Two neighbouring hexes share one side: 12 - 2
    expect(
      cellsOutline(HEX.oddR, [
        { col: 4, row: 3 },
        { col: 5, row: 3 },
      ]),
    ).toHaveLength(10);
    // A hex and its six neighbours: 7 * 6 sides, minus 2 for each of the 12 shared ones
    const flower = [{ col: 4, row: 3 }, ...neighbors(HEX.oddR, { col: 4, row: 3 })];
    expect(cellsOutline(HEX.oddR, flower)).toHaveLength(18);
    // A 2x2 block of squares: 8 outer sides
    expect(
      cellsOutline(SQUARE, [
        { col: 0, row: 0 },
        { col: 1, row: 0 },
        { col: 0, row: 1 },
        { col: 1, row: 1 },
      ]),
    ).toHaveLength(8);
  });

  it('sizes and places tokens as FoundryVTT does', () => {
    const hex1 = tokenPixelSize(HEX.oddR, 1, 1);
    expect(hex1.width).toBe(100);
    expect(Math.round(hex1.height * 1000) / 1000).toBe(115.47);
    expect(tokenPixelSize(SQUARE, 2, 2)).toEqual({ width: 200, height: 200 });

    const at = tokenPositionForCell(HEX.oddR, { col: 4, row: 3 }, 1, 1);
    const center = cellCenter(HEX.oddR, { col: 4, row: 3 });
    expect(at && round({ x: at.x + 50, y: at.y + hex1.height / 2 })).toEqual(round(center));
    expect(tokenPositionForCell(SQUARE, { col: 4, row: 3 }, 2, 2)).toEqual({ x: 400, y: 300 });
    // A bigger hex token's shape decides where it sits: not worked out here
    expect(tokenPositionForCell(HEX.oddR, { col: 4, row: 3 }, 2, 2)).toBeNull();

    expect(tokenCell(HEX.oddR, { x: at?.x ?? 0, y: at?.y ?? 0, width: 1, height: 1 })).toEqual({
      col: 4,
      row: 3,
    });
    expect(tokenCell(SQUARE, { x: 400, y: 300, width: 2, height: 2 })).toEqual({ col: 4, row: 3 });
  });
});
