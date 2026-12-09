/**
 * @fileoverview Hex grid support: changing a scene's grid, cell placement,
 * hex walls and regions, hex pathfinding, and tokens moved or spawned by
 * cell. Mock-socket harness from scene-levels.test.ts.
 */

import type { Mock } from 'vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Shape of the mock Socket.IO client built by {@link buildMockSocket}. */
interface MockSocket {
  connected: boolean;
  on: Mock;
  once: Mock;
  off: Mock;
  emit: Mock;
  disconnect: Mock;
}

vi.mock('axios');
vi.mock('socket.io-client');
vi.mock('../auth.js', () => ({
  authenticateFoundry: vi
    .fn()
    .mockResolvedValue({ session: 'test-session', userId: 'test-user-id' }),
  sessionSocketOptions: (session: string) => ({
    transports: ['websocket'],
    query: { session },
    extraHeaders: { Cookie: `session=${session}` },
  }),
}));
vi.mock('../../utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('../../config/index.js', () => ({
  config: { logLevel: 'info' },
}));

const { FoundryClient } = await import('../client.js');

import * as geo from '../grid-geometry.js';

const SCENE_ID = 'sceneHexAAAAAAAA';
const ACTOR_ID = 'actorAAAAAAAAAAA';
const TOKEN_ID = 'tokenAAAAAAAAAAA';
const HEX = { type: 2, size: 100 };

/** Top-left position of a 1x1 token centred on a hex cell, as FoundryVTT stores it. */
function onCell(col: number, row: number) {
  const c = geo.cellCenter(HEX, { col, row });
  const size = geo.tokenPixelSize(HEX, 1, 1);
  return { x: Math.round(c.x - size.width / 2), y: Math.round(c.y - size.height / 2) };
}

/** A v14 world with one hex-odd-r scene: a wall down x=400 (y 0-600), a token on hex (1, 1). */
function baseWorldData(release: Record<string, unknown> = { generation: 14, build: 371 }) {
  return {
    userId: 'test-user-id',
    world: { id: 'w', title: 'Test World' },
    system: { id: 'lancer', version: '3.0.0' },
    release,
    actors: [
      { _id: ACTOR_ID, name: 'Turret', type: 'npc', prototypeToken: { width: 1, height: 1 } },
    ],
    scenes: [
      {
        _id: SCENE_ID,
        name: 'Hexes',
        active: true,
        navigation: true,
        width: 1000,
        height: 1000,
        padding: 0,
        grid: { type: 2, size: 100, distance: 1, units: '' },
        walls: [{ _id: 'wallAAAAAAAAAAAA', c: [400, 0, 400, 600], move: 20, door: 0, ds: 0 }],
        tiles: [],
        tokens: [
          {
            _id: TOKEN_ID,
            actorId: ACTOR_ID,
            name: 'Turret',
            ...onCell(1, 1),
            width: 1,
            height: 1,
          },
        ],
        regions: [],
      },
    ],
    items: [],
    journal: [],
    messages: [],
    combats: [],
    users: [],
    activeUsers: [],
    settings: [],
    macros: [],
    playlists: [],
    tables: [],
    folders: [],
  };
}

/** Mock socket supporting the 'world' handshake ack and 'modifyDocument' acks. */
function buildMockSocket(worldData: Record<string, unknown>): {
  socket: MockSocket;
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  fire: (event: string, ...args: unknown[]) => void;
  queueModifyResponse: (result: unknown[]) => void;
} {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const modifyResponses: unknown[] = [];
  const socket = {
    connected: true,
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(handler);
      listeners.set(event, existing);
      return socket;
    }),
    once: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const existing = listeners.get(event) ?? [];
      existing.push(handler);
      listeners.set(event, existing);
      return socket;
    }),
    off: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
      const remaining = (listeners.get(event) ?? []).filter((h) => h !== handler);
      listeners.set(event, remaining);
      return socket;
    }),
    emit: vi.fn((event: string, payloadOrAck?: unknown, maybeAck?: (payload: unknown) => void) => {
      if (event === 'world' && typeof payloadOrAck === 'function') {
        (payloadOrAck as (p: unknown) => void)(worldData);
      } else if (event === 'modifyDocument' && typeof maybeAck === 'function') {
        const response = modifyResponses.shift() ?? { result: [{}] };
        maybeAck(response);
      }
      return socket;
    }),
    disconnect: vi.fn(() => {
      socket.connected = false;
      return socket;
    }),
  };
  const fire = (event: string, ...args: unknown[]) => {
    for (const handler of [...(listeners.get(event) ?? [])]) {
      handler(...args);
    }
  };
  /** Queues the next `modifyDocument` ack response (create/update/delete result). */
  const queueModifyResponse = (result: unknown[]) => {
    modifyResponses.push({ result });
  };
  return { socket, listeners, fire, queueModifyResponse };
}

describe('FoundryClient on hex grids', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  async function connectClient(release?: Record<string, unknown>) {
    const { io } = await import('socket.io-client');
    const { authenticateFoundry } = await import('../auth.js');
    vi.mocked(authenticateFoundry).mockResolvedValue({
      session: 'test-session',
      userId: 'test-user-id',
    });
    const harness = buildMockSocket(structuredClone(baseWorldData(release)));
    vi.mocked(io).mockReturnValue(harness.socket as never);
    const client = new FoundryClient({
      baseUrl: 'http://localhost:30000',
      username: 'gm',
      password: 'secret',
      writeEnabled: true,
    });
    const connecting = client.connect();
    await vi.waitFor(() => expect(harness.listeners.get('session')?.length).toBe(1));
    harness.fire('session', { userId: 'test-user-id' });
    await connecting;
    return { client, ...harness };
  }

  /** Every `modifyDocument` request sent, in order. */
  function modifyRequests(socket: MockSocket) {
    return socket.emit.mock.calls
      .filter(([event]) => event === 'modifyDocument')
      .map(
        ([, request]) =>
          request as {
            type: string;
            action: string;
            operation: {
              data?: Array<Record<string, unknown>>;
              updates?: Array<Record<string, unknown>>;
              ids?: string[];
              parentUuid?: string;
            };
          },
      );
  }
  const lastRequest = (socket: MockSocket) => modifyRequests(socket).at(-1);

  it('changes a scene to a hex grid, by name or number', async () => {
    const { client, socket } = await connectClient();
    const sent = await client.updateScene(SCENE_ID, {
      gridType: 'hex-even-q',
      gridSize: 140,
      gridDistance: 1,
    });
    expect(sent).toEqual({ grid: { type: 5, size: 140, distance: 1 } });
    expect(lastRequest(socket)).toMatchObject({
      type: 'Scene',
      operation: { updates: [{ _id: SCENE_ID, grid: { type: 5, size: 140, distance: 1 } }] },
    });
    await client.updateScene(SCENE_ID, { gridType: 1 });
    expect(lastRequest(socket)?.operation.updates?.[0]).toMatchObject({ grid: { type: 1 } });
    await expect(client.updateScene(SCENE_ID, { gridType: 'hexagon' })).rejects.toThrow(
      /Unknown grid type "hexagon": use gridless, square, hex-odd-r/,
    );
    await expect(client.updateScene(SCENE_ID, { gridSize: 4 })).rejects.toThrow(/at least 8/);
  });

  it('places a light on the centre of a hex cell', async () => {
    const { client, socket } = await connectClient();
    await client.createLight(SCENE_ID, { gridCol: 4, gridRow: 3 });
    expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({ x: 450, y: 318 });
  });

  it('walls in hex cells along their edges, and refuses square vertices on hex grids', async () => {
    const { client, socket } = await connectClient();
    await client.createWalls(SCENE_ID, [
      {
        cells: [
          { col: 4, row: 3 },
          { col: 5, row: 3 },
        ],
        type: 'wall',
      },
    ]);
    const walls = lastRequest(socket)?.operation.data ?? [];
    expect(walls).toHaveLength(10);
    for (const w of walls) {
      expect((w.c as number[]).every(Number.isInteger)).toBe(true);
    }
    // The shared side (x=500) is left open
    expect(walls.some((w) => (w.c as number[])[0] === 500 && (w.c as number[])[2] === 500)).toBe(
      false,
    );
    await expect(client.createWalls(SCENE_ID, [{ rect: { col: 1, row: 1 } }])).rejects.toThrow(
      /hex grid give cells/,
    );
    await expect(
      client.createWall(SCENE_ID, { fromCol: 0, fromRow: 0, toCol: 1, toRow: 0 }),
    ).rejects.toThrow(/square-grid vertices/);
  });

  it('builds regions from hex cells and rings, as grid shapes on v14', async () => {
    const { client, socket } = await connectClient();
    await client.createRegion(SCENE_ID, {
      name: 'Reactor arc',
      shapes: [
        { type: 'ring', col: 5, row: 5, radius: 2, innerRadius: 1 },
        { type: 'cells', cells: [{ col: 0, row: 0 }] },
      ],
    });
    const shapes = lastRequest(socket)?.operation.data?.[0]?.shapes as Array<{
      type: string;
      offsets: Array<{ i: number; j: number }>;
    }>;
    expect(shapes.map((s) => s.type)).toEqual(['grid', 'grid']);
    // 6 hexes at distance 1 and 12 at distance 2
    expect(shapes[0]?.offsets).toHaveLength(18);
    expect(shapes[0]?.offsets).not.toContainEqual({ i: 5, j: 5 });
    expect(shapes[1]?.offsets).toEqual([{ i: 0, j: 0 }]);
    await expect(
      client.createRegion(SCENE_ID, {
        name: 'x',
        shapes: [{ type: 'ring', col: 1, row: 1, radius: 1, innerRadius: 2 }],
      }),
    ).rejects.toThrow(/innerRadius/);
  });

  it('gives FoundryVTT v13 one hex polygon per cell', async () => {
    const { client, socket } = await connectClient({ version: '13.351' });
    await client.createRegion(SCENE_ID, {
      name: 'Cover',
      shapes: [
        {
          type: 'cells',
          cells: [
            { col: 4, row: 3 },
            { col: 5, row: 3 },
          ],
        },
      ],
    });
    const shapes = lastRequest(socket)?.operation.data?.[0]?.shapes as Array<{
      type: string;
      points: number[];
    }>;
    expect(shapes).toHaveLength(2);
    expect(shapes[0]?.type).toBe('polygon');
    expect(shapes[0]?.points).toHaveLength(12);
  });

  it('routes a token hex by hex around a wall', async () => {
    const { client, socket } = await connectClient();
    const target = onCell(6, 1);
    const result = await client.moveTokenPathfind(SCENE_ID, TOKEN_ID, target.x, target.y);
    expect(result.blocked).toBe(false);
    expect(result.path.length).toBeGreaterThan(5);
    expect(result.path.at(-1)).toEqual(target);
    // Every waypoint is a hex the token fits on, and no step crosses the wall
    const size = geo.tokenPixelSize(HEX, 1, 1);
    const centres = [onCell(1, 1), ...result.path].map((p) => ({
      x: p.x + size.width / 2,
      y: p.y + size.height / 2,
    }));
    for (let i = 1; i < centres.length; i++) {
      const a = centres[i - 1] as { x: number; y: number };
      const b = centres[i] as { x: number; y: number };
      const crosses = (a.x - 400) * (b.x - 400) < 0 && Math.min(a.y, b.y) < 600;
      expect(crosses).toBe(false);
      const cell = geo.cellAt(HEX, b);
      expect(onCell(cell.col, cell.row)).toEqual(result.path[i - 1]);
    }
    expect(modifyRequests(socket).filter((r) => r.type === 'Token')).toHaveLength(
      result.path.length,
    );
  });

  it('moves and spawns tokens by hex cell', async () => {
    const { client, socket } = await connectClient();
    expect(client.tokenPositionOnCell(SCENE_ID, TOKEN_ID, { col: 4, row: 3 })).toEqual(
      onCell(4, 3),
    );

    await client.spawnToken(SCENE_ID, ACTOR_ID, Number.NaN, Number.NaN, {
      cell: { col: 2, row: 2 },
    });
    expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject(onCell(2, 2));

    // A 2x2 hex token's shape decides where it sits: FoundryVTT (the module) works it out
    await expect(
      client.spawnToken(SCENE_ID, ACTOR_ID, Number.NaN, Number.NaN, {
        cell: { col: 2, row: 2 },
        width: 2,
        height: 2,
      }),
    ).rejects.toThrow(/companion module 0.12.0/);
    const positioner = vi.fn().mockResolvedValue({ x: 123.4, y: 456.6 });
    client.setTokenCellPositioner(positioner);
    await client.spawnToken(SCENE_ID, ACTOR_ID, Number.NaN, Number.NaN, {
      cell: { col: 2, row: 2 },
      width: 2,
      height: 2,
    });
    expect(positioner).toHaveBeenCalledWith(SCENE_ID, { col: 2, row: 2 }, { width: 2, height: 2 });
    expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({ x: 123, y: 457, width: 2 });
  });

  it("sets an actor's portrait, on creation or later", async () => {
    const { client, socket } = await connectClient();
    await client.createWorldActor(
      'Turret',
      'npc',
      undefined,
      undefined,
      undefined,
      'art/turret.webp',
    );
    expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({ img: 'art/turret.webp' });
    const sent = await client.updateActor(ACTOR_ID, { img: ' art/turret-2.png ' });
    expect(sent).toEqual({ img: 'art/turret-2.png' });
    expect(lastRequest(socket)).toMatchObject({
      type: 'Actor',
      operation: { updates: [{ _id: ACTOR_ID, img: 'art/turret-2.png' }] },
    });
    await expect(client.updateActor(ACTOR_ID, { img: 'art/turret.txt' })).rejects.toThrow(
      /img must be an image file path/,
    );
    await expect(client.updateActor(ACTOR_ID, {})).rejects.toThrow(/Give name or img/);
  });
});
