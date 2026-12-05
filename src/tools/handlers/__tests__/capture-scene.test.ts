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
    getScenes: () => [{ _id: ACTIVE, active: true }],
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
});
