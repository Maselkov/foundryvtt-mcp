import { describe, expect, it, vi } from 'vitest';
import type { FoundryClient } from '../../../foundry/client.js';
import type { ModuleBridge } from '../../../foundry/module-bridge.js';
import { handleCaptureScene } from '../module-bridge.js';

const ACTIVE = 'activeSceneAAAAA';
const OTHER = 'otherSceneAAAAAA';

function setup(reply: Record<string, unknown>) {
  const send = vi.fn().mockResolvedValue({
    sceneName: 'Tower',
    image: 'AAAA',
    mimeType: 'image/webp',
    width: 1920,
    height: 1080,
    ...reply,
  });
  const bridge = {
    send,
    describeModuleVersion: () => '0.7.0',
  } as unknown as ModuleBridge;
  const client = {
    getScenes: () => [
      {
        _id: ACTIVE,
        active: true,
        levels: [{ _id: 'levelGroundAAAAA' }, { _id: 'levelUpperAAAAAA' }],
      },
      { _id: OTHER, active: false, levels: [{ _id: 'defaultLevel0000' }] },
    ],
    resolveLevelIds: vi.fn((_scene: string, refs: string[]) =>
      refs.map((r) => (r === 'Upper' ? 'levelUpperAAAAAA' : r)),
    ),
  } as unknown as FoundryClient;
  return { send, bridge, client };
}

describe('handleCaptureScene', () => {
  it('captures the viewed scene when nothing is asked for', async () => {
    const { send, bridge, client } = setup({ sceneId: ACTIVE, levelId: null });
    const result = await handleCaptureScene({}, bridge, client);
    expect(send).toHaveBeenCalledWith('capture_scene', {});
    expect(result.content[0]?.text).toContain('Scene Captured: Tower');
  });

  it('asks for a level of the active scene by name, and names it', async () => {
    const { send, bridge, client } = setup({
      sceneId: ACTIVE,
      levelId: 'levelUpperAAAAAA',
      levelName: 'Upper',
    });
    const result = await handleCaptureScene({ level: 'Upper' }, bridge, client);
    expect(send).toHaveBeenCalledWith('capture_scene', {
      sceneId: ACTIVE,
      levelId: 'levelUpperAAAAAA',
    });
    expect(result.content[0]?.text).toContain('**Level:** Upper');
  });

  it('refuses a capture of the wrong view from a module before 0.8.0', async () => {
    // A 0.7.0 module ignores the parameters and captures what it views.
    const { bridge, client } = setup({ sceneId: ACTIVE });
    await expect(handleCaptureScene({ sceneId: OTHER }, bridge, client)).rejects.toThrow(
      /needs module 0\.8\.0 or later/,
    );
  });

  it('passes framing through and says which cells are in frame', async () => {
    const { send, bridge, client } = setup({
      sceneId: ACTIVE,
      cells: { fromCol: 10, fromRow: 4, toCol: 29, toRow: 15 },
      view: { x: 2000, y: 1000, zoom: 0.9, requestedZoom: 0.9 },
      labelStep: 1,
    });
    const result = await handleCaptureScene(
      { area: { col: 10, row: 4, width: 20, height: 12 } },
      bridge,
      client,
    );
    expect(send).toHaveBeenCalledWith('capture_scene', {
      area: { col: 10, row: 4, width: 20, height: 12 },
    });
    const text = result.content[0]?.text ?? '';
    expect(text).toContain('columns 10-29, rows 4-15');
    expect(text).not.toContain('Grid labels mark');
  });

  it("notes Foundry's zoom limit and skipped labels", async () => {
    const { bridge, client } = setup({
      sceneId: ACTIVE,
      cells: { fromCol: 0, fromRow: 0, toCol: 49, toRow: 55 },
      view: { x: 0, y: 0, zoom: 0.25, requestedZoom: 0.05 },
      labelStep: 2,
    });
    const result = await handleCaptureScene(
      { center: { col: 25, row: 28 }, zoom: 0.05 },
      bridge,
      client,
    );
    const text = result.content[0]?.text ?? '';
    expect(text).toContain("asked 0.05; Foundry's zoom limits apply");
    expect(text).toContain('one cell in each 2x2 block');
  });

  it('refuses framing that a module before 0.9.0 ignored', async () => {
    const { bridge, client } = setup({ sceneId: ACTIVE });
    await expect(
      handleCaptureScene({ center: { col: 3, row: 4 } }, bridge, client),
    ).rejects.toThrow(/need module 0\.9\.0 or later/);
  });

  it('rejects bad framing before sending anything', async () => {
    const { send, bridge, client } = setup({ sceneId: ACTIVE });
    await expect(
      handleCaptureScene({ area: { col: 1, row: 1 }, zoom: 2 }, bridge, client),
    ).rejects.toThrow(/either area, or center/);
    await expect(
      handleCaptureScene({ area: { col: 1, row: 1, width: 0 } }, bridge, client),
    ).rejects.toThrow(/area.width must be greater than 0/);
    await expect(
      handleCaptureScene({ center: { col: 'a', row: 1 } as never }, bridge, client),
    ).rejects.toThrow(/center.col must be a number/);
    await expect(handleCaptureScene({ zoom: -1 }, bridge, client)).rejects.toThrow(/zoom/);
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves out the level line on a one-level scene', async () => {
    const { bridge, client } = setup({
      sceneId: OTHER,
      levelId: 'defaultLevel0000',
      levelName: 'Level',
      cells: { fromCol: 0, fromRow: 0, toCol: 9, toRow: 9 },
      view: { x: 0, y: 0, zoom: 0.186, requestedZoom: 0.185 },
    });
    const result = await handleCaptureScene({ sceneId: OTHER }, bridge, client);
    const text = result.content[0]?.text ?? '';
    expect(text).not.toContain('**Level:**');
    expect(text).not.toContain('zoom limits');
  });
});
