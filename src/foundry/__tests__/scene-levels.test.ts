/**
 * @fileoverview Tests for FoundryVTT v14 scene levels: listing, resolving
 * level references, level CRUD, multi-level create_scene, and the level
 * options on placeables and tokens. Mock-socket harness from
 * wall-mutations.test.ts.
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

const SCENE_ID = 'sceneAAAAAAAAAAA';
const GROUND = 'defaultLevel0000';
const UPPER = 'levelUpperAAAAAA';
const ACTOR_ID = 'actorAAAAAAAAAAA';

/** A v14 world: one scene with two levels (listed upper first) and a token on the ground. */
function baseWorldData(release: Record<string, unknown> = { generation: 14, build: 371 }) {
  return {
    userId: 'test-user-id',
    world: { id: 'w', title: 'Test World' },
    system: { id: 'lancer', version: '3.0.0' },
    release,
    actors: [{ _id: ACTOR_ID, name: 'Witch', type: 'npc', prototypeToken: { name: 'Witch' } }],
    scenes: [
      {
        _id: SCENE_ID,
        name: 'Tower',
        active: true,
        navigation: true,
        width: 1000,
        height: 1000,
        padding: 0,
        grid: { type: 1, size: 100, distance: 5, units: 'm' },
        initialLevel: GROUND,
        levels: [
          {
            _id: UPPER,
            name: 'Upper',
            elevation: { bottom: 20, top: 40 },
            visibility: { levels: [GROUND] },
            sort: 0,
          },
          {
            _id: GROUND,
            name: 'Ground',
            elevation: { bottom: 0, top: 20 },
            background: { src: 'maps/ground.webp', color: '#999999' },
            visibility: { levels: [] },
            sort: 0,
          },
        ],
        walls: [{ _id: 'wallAAAAAAAAAAAA', c: [0, 0, 100, 0], levels: [UPPER] }],
        tiles: [],
        tokens: [{ _id: 'tokenAAAAAAAAAAA', name: 'Witch', level: GROUND, x: 0, y: 0 }],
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
    folders: [
      { _id: 'folderMapsAAAAAA', name: 'Ship Maps', type: 'Scene' },
      { _id: 'folderActorAAAAA', name: 'Ship Maps', type: 'Actor' },
    ],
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

describe('FoundryClient scene levels', () => {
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

  describe('token appearance', () => {
    const TOKEN_ID = 'tokenAAAAAAAAAAA';
    /** Ties the scene's token to the actor and gives it a mirrored image. */
    function tieToken(client: InstanceType<typeof FoundryClient>) {
      const scene = client
        .getWorldData()
        ?.scenes.find((sc) => (sc as { _id: string })._id === SCENE_ID) as {
        tokens: Array<Record<string, unknown>>;
      };
      Object.assign(scene.tokens[0] as object, {
        actorId: ACTOR_ID,
        texture: { src: 'tokens/witch.webp', scaleX: -1, scaleY: 1 },
      });
    }

    it('spawns a token at a given size, scale and disposition over the prototype', async () => {
      const { client, socket } = await connectClient();
      await client.spawnToken(SCENE_ID, ACTOR_ID, 0, 0, {
        width: 2,
        height: 2,
        scale: 1.5,
        disposition: 'hostile',
        displayName: 'hover',
      });
      expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({
        name: 'Witch',
        width: 2,
        height: 2,
        texture: { scaleX: 1.5, scaleY: 1.5 },
        disposition: -1,
        displayName: 30,
      });
    });

    it('resizes placed tokens, keeping a mirrored image mirrored', async () => {
      const { client, socket } = await connectClient();
      tieToken(client);
      await client.updateTokens(SCENE_ID, [TOKEN_ID], {
        width: 3,
        height: 3,
        scale: 0.8,
        sightRange: 10,
      });
      expect(lastRequest(socket)).toMatchObject({
        type: 'Token',
        action: 'update',
        operation: {
          parentUuid: `Scene.${SCENE_ID}`,
          updates: [
            {
              _id: TOKEN_ID,
              width: 3,
              height: 3,
              'texture.scaleX': -0.8,
              'texture.scaleY': 0.8,
              'sight.range': 10,
              'sight.enabled': true,
            },
          ],
        },
      });
    });

    it("sets the prototype token and, with updateTokens, the actor's placed tokens", async () => {
      const { client, socket } = await connectClient();
      tieToken(client);
      const result = await client.updatePrototypeToken(ACTOR_ID, {
        width: 2,
        height: 2,
        actorLink: false,
        updateTokens: true,
      });
      const requests = modifyRequests(socket);
      expect(requests[0]).toMatchObject({
        type: 'Actor',
        operation: {
          updates: [
            {
              _id: ACTOR_ID,
              'prototypeToken.width': 2,
              'prototypeToken.height': 2,
              'prototypeToken.actorLink': false,
            },
          ],
        },
      });
      expect(requests[1]).toMatchObject({
        type: 'Token',
        operation: { updates: [{ _id: TOKEN_ID, width: 2, height: 2 }] },
      });
      expect(requests[1]?.operation.updates?.[0]).not.toHaveProperty('actorLink');
      expect(result.placed).toEqual([
        { sceneId: SCENE_ID, sceneName: 'Tower', tokenIds: [TOKEN_ID] },
      ]);
    });

    it('locks rotation and sets facing on placed tokens and the prototype token', async () => {
      const { client, socket } = await connectClient();
      tieToken(client);
      await client.updateTokens(SCENE_ID, [TOKEN_ID], { lockRotation: true, rotation: -90 });
      expect(lastRequest(socket)).toMatchObject({
        type: 'Token',
        operation: { updates: [{ _id: TOKEN_ID, lockRotation: true, rotation: 270 }] },
      });
      await client.updatePrototypeToken(ACTOR_ID, { lockRotation: false, rotation: 450 });
      expect(modifyRequests(socket).at(-1)).toMatchObject({
        type: 'Actor',
        operation: {
          updates: [
            { _id: ACTOR_ID, 'prototypeToken.lockRotation': false, 'prototypeToken.rotation': 90 },
          ],
        },
      });
      await expect(
        client.updateTokens(SCENE_ID, [TOKEN_ID], { lockRotation: 'yes' as never }),
      ).rejects.toThrow(/lockRotation must be true or false/);
      await expect(
        client.updateTokens(SCENE_ID, [TOKEN_ID], { rotation: Number.NaN }),
      ).rejects.toThrow(/rotation must be a number/);
    });

    it('refuses bad values and unknown tokens before sending anything', async () => {
      const { client, socket } = await connectClient();
      await expect(client.updateTokens(SCENE_ID, [TOKEN_ID], { width: 0 })).rejects.toThrow(
        /width/,
      );
      await expect(
        client.updateTokens(SCENE_ID, [TOKEN_ID], { displayName: 'sometimes' as never }),
      ).rejects.toThrow(/displayName must be one of/);
      await expect(
        client.updateTokens(SCENE_ID, ['missingTokenAAAA'], { width: 2 }),
      ).rejects.toThrow(/Token not found/);
      await expect(client.updateTokens(SCENE_ID, [TOKEN_ID], {})).rejects.toThrow(
        /Nothing to change/,
      );
      await expect(
        client.updatePrototypeToken(ACTOR_ID, { image: 'tokens/notes.txt' }),
      ).rejects.toThrow(/image or video/);
      await expect(client.updatePrototypeToken(ACTOR_ID, {})).rejects.toThrow(/Nothing to change/);
      expect(modifyRequests(socket)).toHaveLength(0);
    });
  });

  describe('resizeScene', () => {
    /** The cached test scene, with placeables of every kind added. */
    function furnish(
      client: InstanceType<typeof FoundryClient>,
      extra: Record<string, unknown> = {},
    ) {
      const scene = client
        .getWorldData()
        ?.scenes.find((sc) => (sc as { _id: string })._id === SCENE_ID) as Record<string, unknown>;
      Object.assign(scene, {
        tiles: [{ _id: 'tileAAAAAAAAAAAA', x: 100, y: 100 }],
        notes: [{ _id: 'noteAAAAAAAAAAAA', x: 950, y: 50 }],
        initial: { x: 500, y: 500, scale: 1 },
        regions: [
          {
            _id: 'regionAAAAAAAAAA',
            name: 'Zones',
            shapes: [
              { type: 'rectangle', x: 0, y: 0, width: 200, height: 100 },
              { type: 'polygon', points: [0, 0, 100, 0, 100, 100], origin: null },
              { type: 'emanation', base: { type: 'circle', x: 50, y: 50, radius: 10 }, radius: 50 },
              { type: 'grid', offsets: [{ i: 1, j: 2 }], origin: { x: 250, y: 150 } },
            ],
          },
          { _id: 'regionBBBBBBBBBB', name: 'Odd', shapes: [{ type: 'blob', x: 0, y: 0 }] },
        ],
        ...extra,
      });
      return scene;
    }
    const requestFor = (socket: MockSocket, type: string) =>
      modifyRequests(socket).find((r) => r.type === type) as
        | { operation: { updates?: Array<Record<string, unknown>> } & Record<string, unknown> }
        | undefined;

    it('grows a padding-free scene and moves everything with the map', async () => {
      const { client, socket } = await connectClient();
      furnish(client);
      const result = await client.resizeScene(SCENE_ID, { left: 2, top: 1 });
      expect(result).toMatchObject({ width: 1200, height: 1100, dx: 200, dy: 100, offMap: [] });
      expect(modifyRequests(socket)[0]).toMatchObject({
        type: 'Scene',
        operation: {
          updates: [
            { _id: SCENE_ID, width: 1200, height: 1100, initial: { x: 700, y: 600, scale: 1 } },
          ],
        },
      });
      expect(requestFor(socket, 'Wall')?.operation.updates).toEqual([
        { _id: 'wallAAAAAAAAAAAA', c: [200, 100, 300, 100] },
      ]);
      expect(requestFor(socket, 'Token')?.operation).toMatchObject({
        updates: [{ _id: 'tokenAAAAAAAAAAA', x: 200, y: 100 }],
        animate: false,
        teleport: true,
      });
      expect(requestFor(socket, 'Region')?.operation.updates).toEqual([
        {
          _id: 'regionAAAAAAAAAA',
          shapes: [
            { type: 'rectangle', x: 200, y: 100, width: 200, height: 100 },
            { type: 'polygon', points: [200, 100, 300, 100, 300, 200], origin: null },
            { type: 'emanation', base: { type: 'circle', x: 250, y: 150, radius: 10 }, radius: 50 },
            { type: 'grid', offsets: [{ i: 2, j: 4 }], origin: { x: 450, y: 250 } },
          ],
        },
      ]);
      expect(result.skipped).toEqual([
        'Region "Odd" (regionBBBBBBBBBB): a shape of unknown type "blob"; the region was not moved',
      ]);
      expect(result.moved).toMatchObject({ walls: 1, tokens: 1, tiles: 1, notes: 1, regions: 1 });
    });

    it('reports placeables cropped off the map without deleting them', async () => {
      const { client, socket } = await connectClient();
      furnish(client);
      const result = await client.resizeScene(SCENE_ID, { left: -2, right: -1 });
      expect(result).toMatchObject({ width: 700, dx: -200, dy: 0 });
      expect(result.offMap).toEqual(
        expect.arrayContaining([
          'Token "Witch" (tokenAAAAAAAAAAA)',
          'Tile (tileAAAAAAAAAAAA)',
          'Note (noteAAAAAAAAAAAA)',
          'Region "Zones" (regionAAAAAAAAAA)',
        ]),
      );
      expect(modifyRequests(socket).some((r) => r.action === 'delete')).toBe(false);
    });

    it('reports placeables cropped off the right without moving anything', async () => {
      const { client, socket } = await connectClient();
      furnish(client);
      const result = await client.resizeScene(SCENE_ID, { right: -1 });
      expect(result).toMatchObject({ width: 900, dx: 0, offMap: ['Note (noteAAAAAAAAAAAA)'] });
      expect(modifyRequests(socket).map((r) => r.type)).toEqual(['Scene']);
    });

    it("accounts for the scene's padding", async () => {
      const { client } = await connectClient();
      furnish(client, { padding: 0.25 });
      // 1000 px at 25%: 300 px padding. Adding 3 on the left: 1300 px -> 400 px padding.
      expect(await client.resizeScene(SCENE_ID, { left: 3 })).toMatchObject({ dx: 400, dy: 0 });
    });

    it('can resize without moving anything', async () => {
      const { client, socket } = await connectClient();
      furnish(client);
      const result = await client.resizeScene(SCENE_ID, { left: 2, shiftContents: false });
      expect(result).toMatchObject({ dx: 0, initialViewShifted: false });
      expect(modifyRequests(socket).map((r) => r.type)).toEqual(['Scene']);
    });

    it('refuses hex grids, no change, fractions and a too-small result', async () => {
      const { client, socket } = await connectClient();
      await expect(client.resizeScene(SCENE_ID, {})).rejects.toThrow(/at least one of left/);
      await expect(client.resizeScene(SCENE_ID, { left: 1.5 })).rejects.toThrow(/whole number/);
      await expect(client.resizeScene(SCENE_ID, { right: -10 })).rejects.toThrow(
        /at least one grid space/,
      );
      furnish(client, { grid: { type: 2, size: 100 } });
      await expect(client.resizeScene(SCENE_ID, { right: 1 })).rejects.toThrow(/not hex grids/);
      expect(modifyRequests(socket)).toHaveLength(0);
    });
  });

  describe('updateScene', () => {
    it('renames a scene and moves it to a Scene folder named case-insensitively', async () => {
      const { client, socket } = await connectClient();
      const sent = await client.updateScene(SCENE_ID, {
        name: '  Hold  ',
        navName: 'Cargo Hold',
        navigation: false,
        folder: 'ship maps',
      });
      expect(sent).toEqual({
        name: 'Hold',
        navName: 'Cargo Hold',
        navigation: false,
        folder: 'folderMapsAAAAAA',
      });
      expect(lastRequest(socket)).toMatchObject({
        type: 'Scene',
        action: 'update',
        operation: { updates: [{ _id: SCENE_ID, ...sent }] },
      });
    });

    it('takes a scene out of its folder with an empty folder', async () => {
      const { client, socket } = await connectClient();
      await client.updateScene(SCENE_ID, { folder: '' });
      expect(lastRequest(socket)?.operation.updates).toEqual([{ _id: SCENE_ID, folder: null }]);
    });

    it('refuses bad changes before sending anything', async () => {
      const { client, socket } = await connectClient();
      await expect(client.updateScene(SCENE_ID, { name: '  ' })).rejects.toThrow(/non-empty/);
      await expect(client.updateScene(SCENE_ID, {})).rejects.toThrow(/At least one/);
      await expect(client.updateScene(SCENE_ID, { folder: 'Nowhere' })).rejects.toThrow(
        /No Scene folder "Nowhere". Scene folders: "Ship Maps"/,
      );
      await expect(client.updateScene('missingSceneAAAA', { name: 'X' })).rejects.toThrow(
        /Scene not found/,
      );
      expect(modifyRequests(socket)).toHaveLength(0);
    });
  });

  describe('listLevels / resolveLevelIds', () => {
    it('lists levels lowest first and marks the initial one', async () => {
      const { client } = await connectClient();
      const levels = client.listLevels(SCENE_ID);
      expect(levels.map((l) => [l.name, l.bottom, l.top, l.initial])).toEqual([
        ['Ground', 0, 20, true],
        ['Upper', 20, 40, false],
      ]);
      expect(levels[1]?.visibleLevels).toEqual([GROUND]);
    });

    it('resolves ids and names in any case', async () => {
      const { client } = await connectClient();
      expect(client.resolveLevelIds(SCENE_ID, ['upper', GROUND])).toEqual([UPPER, GROUND]);
    });

    it('names the levels there are when a reference matches none', async () => {
      const { client } = await connectClient();
      expect(() => client.resolveLevelIds(SCENE_ID, ['Roof'])).toThrow(
        /No level "Roof".*Ground \(defaultLevel0000\), Upper/,
      );
    });
  });

  describe('placeables and tokens', () => {
    it('puts a wall on the named levels', async () => {
      const { client, socket } = await connectClient();
      await client.createWall(SCENE_ID, { x1: 0, y1: 0, x2: 100, y2: 0, levels: ['Upper'] });
      expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({ levels: [UPPER] });
    });

    it('leaves levels to FoundryVTT when none are given, and sends [] for every level', async () => {
      const { client, socket } = await connectClient();
      await client.createWall(SCENE_ID, { x1: 0, y1: 0, x2: 100, y2: 0 });
      expect(lastRequest(socket)?.operation.data?.[0]).not.toHaveProperty('levels');
      await client.createDrawing(SCENE_ID, { x: 0, y: 0, width: 100, height: 100, levels: [] });
      expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({ levels: [] });
    });

    it('refuses an unknown level before sending anything', async () => {
      const { client, socket } = await connectClient();
      await expect(
        client.createRegion(SCENE_ID, { name: 'EZ', levels: ['Basement'] }),
      ).rejects.toThrow(/No level "Basement"/);
      expect(modifyRequests(socket)).toHaveLength(0);
    });

    it("spawns a token on a level's floor", async () => {
      const { client, socket } = await connectClient();
      await client.spawnToken(SCENE_ID, ACTOR_ID, 100, 100, { level: 'upper' });
      expect(lastRequest(socket)?.operation.data?.[0]).toMatchObject({
        level: UPPER,
        elevation: 20,
      });
    });

    it('moves a token to another level', async () => {
      const { client, socket } = await connectClient();
      await client.moveToken(SCENE_ID, 'tokenAAAAAAAAAAA', 200, 200, { level: 'Upper' });
      expect(lastRequest(socket)?.operation.updates?.[0]).toEqual({
        _id: 'tokenAAAAAAAAAAA',
        x: 200,
        y: 200,
        level: UPPER,
        elevation: 20,
      });
    });
  });

  describe('pathfinding', () => {
    /** A wall across the whole scene at x=300, on the given levels. */
    async function withBarrier(levels: string[]) {
      const harness = await connectClient();
      const scene = harness.client.getScenes().find((sc) => sc._id === SCENE_ID);
      scene?.walls?.push({ _id: 'wallBarrierAAAAA', c: [300, -100, 300, 1100], levels });
      return harness;
    }

    it("ignores walls on other levels than the token's", async () => {
      const { client } = await withBarrier([UPPER]);
      const result = await client.moveTokenPathfind(SCENE_ID, 'tokenAAAAAAAAAAA', 500, 0);
      expect(result.path).toEqual([{ x: 500, y: 0 }]); // straight through
    });

    it("routes around walls on the token's level and walls on every level", async () => {
      for (const levels of [[GROUND], []]) {
        const { client } = await withBarrier(levels);
        const result = await client.moveTokenPathfind(SCENE_ID, 'tokenAAAAAAAAAAA', 500, 0);
        expect(result.path.length, JSON.stringify(levels)).toBeGreaterThan(1);
      }
    });
  });

  describe('createLevel / updateLevel / deleteLevel', () => {
    it('stacks a new level on the highest one by default', async () => {
      const { client, socket } = await connectClient();
      await client.createLevel(SCENE_ID, { name: 'Roof', visibleLevels: ['Upper', 'Ground'] });
      const request = lastRequest(socket);
      expect(request?.type).toBe('Level');
      expect(request?.operation.parentUuid).toBe(`Scene.${SCENE_ID}`);
      expect(request?.operation.data?.[0]).toEqual({
        name: 'Roof',
        // grid distance 5: FoundryVTT's default height is 4 grid distances
        elevation: { bottom: 40, top: 60 },
        visibility: { levels: [UPPER, GROUND] },
      });
    });

    it('refuses a top below the bottom', async () => {
      const { client } = await connectClient();
      await expect(
        client.createLevel(SCENE_ID, { name: 'Pit', bottom: 0, top: -10 }),
      ).rejects.toThrow(/top \(-10\) is below bottom \(0\)/);
    });

    it('updates only the fields given, and the initial level on the scene', async () => {
      const { client, socket } = await connectClient();
      await client.updateLevel(SCENE_ID, 'Upper', {
        name: 'Loft',
        backgroundSrc: '',
        initial: true,
      });
      const [levelUpdate, sceneUpdate] = modifyRequests(socket).slice(-2);
      expect(levelUpdate?.type).toBe('Level');
      expect(levelUpdate?.operation.updates?.[0]).toEqual({
        _id: UPPER,
        name: 'Loft',
        'background.src': null,
      });
      expect(sceneUpdate?.type).toBe('Scene');
      expect(sceneUpdate?.operation.updates?.[0]).toEqual({ _id: SCENE_ID, initialLevel: UPPER });
    });

    it('refuses to delete a level tokens stand on unless forced', async () => {
      const { client, socket } = await connectClient();
      await expect(client.deleteLevel(SCENE_ID, 'Ground')).rejects.toThrow(/1 token\(s\)/);
      expect(modifyRequests(socket)).toHaveLength(0);
      await client.deleteLevel(SCENE_ID, 'Ground', { force: true });
      expect(lastRequest(socket)?.operation.ids).toEqual([GROUND]);
    });

    it("refuses to delete the scene's only level", async () => {
      const { client } = await connectClient();
      const scene = client.getScenes().find((s) => s._id === SCENE_ID);
      if (scene?.levels) {
        scene.levels = scene.levels.filter((l) => l._id === UPPER);
      }
      await expect(client.deleteLevel(SCENE_ID, 'Upper')).rejects.toThrow(/only level/);
    });

    it('refuses levels on FoundryVTT before v14', async () => {
      const { client } = await connectClient({ version: '13.351' });
      await expect(client.createLevel(SCENE_ID, { name: 'Roof' })).rejects.toThrow(/v14/);
    });
  });

  describe('createScene with levels', () => {
    it('stacks the levels, gives the first the background, and shows lower levels', async () => {
      const { client, socket } = await connectClient();
      await client.createScene('House', 'maps/house.webp', {
        width: 1000,
        height: 1000,
        gridDistance: 5,
        levels: [
          { name: 'Cellar', bottom: -20, top: 0 },
          { name: 'Ground' },
          { name: 'Attic', backgroundSrc: 'maps/attic.webp' },
        ],
        initialLevel: 'Ground',
      });
      const data = lastRequest(socket)?.operation.data?.[0] as {
        levels: Array<{
          _id: string;
          name: string;
          elevation: unknown;
          background?: unknown;
          visibility: { levels: string[] };
        }>;
        initialLevel: string;
      };
      expect(data.levels.map((l) => [l.name, l.elevation])).toEqual([
        ['Cellar', { bottom: -20, top: 0 }],
        ['Ground', { bottom: 0, top: 20 }],
        ['Attic', { bottom: 20, top: 40 }],
      ]);
      const [cellar, ground, attic] = data.levels;
      expect(cellar?._id).toBe(GROUND);
      expect(cellar?.background).toEqual({ src: 'maps/house.webp', color: '#999999' });
      expect(ground?.background).toBeUndefined();
      expect(attic?.visibility.levels).toEqual([cellar?._id, ground?._id]);
      expect(data.initialLevel).toBe(ground?._id);
      expect(new Set(data.levels.map((l) => l._id)).size).toBe(3);
      for (const level of data.levels) {
        expect(level._id).toMatch(/^[a-zA-Z0-9]{16}$/);
      }
    });

    it('refuses two levels with the same name', async () => {
      const { client } = await connectClient();
      await expect(
        client.createScene('House', 'maps/house.webp', {
          width: 1000,
          height: 1000,
          levels: [{ name: 'Floor' }, { name: 'floor' }],
        }),
      ).rejects.toThrow(/Two levels are named/);
    });
  });
});
