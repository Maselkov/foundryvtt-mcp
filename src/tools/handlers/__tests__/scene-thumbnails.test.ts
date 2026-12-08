import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FoundryClient } from '../../../foundry/client.js';
import type { ModuleBridge } from '../../../foundry/module-bridge.js';
import {
  handleGenerateSceneThumbnail,
  scheduleSceneThumbnail,
  THUMBNAIL_DEBOUNCE_MS,
  thenThumbnail,
} from '../scene-thumbnails.js';

function bridge(opts: { connected?: boolean; supports?: boolean; result?: unknown } = {}) {
  return {
    isConnected: vi.fn(() => opts.connected ?? true),
    supports: vi.fn(() => opts.supports ?? true),
    send: vi.fn(async (_type: string, params: Record<string, unknown>) => ({
      sceneId: params.sceneId,
      sceneName: 'Map',
      thumb: 'worlds/w/assets/scenes/abc-thumb.webp',
      ...(opts.result as object),
    })),
  };
}

const client = (scenes: { _id: string; active?: boolean }[] = [], write = true) =>
  ({ getScenes: () => scenes, isWriteEnabled: () => write }) as unknown as FoundryClient;

describe('scheduled scene thumbnails', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('draws once after a burst of changes to one scene', async () => {
    const b = bridge();
    for (let i = 0; i < 5; i++) {
      scheduleSceneThumbnail(b as unknown as ModuleBridge, 'scene1');
    }
    expect(b.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS);
    expect(b.send).toHaveBeenCalledTimes(1);
    expect(b.send).toHaveBeenCalledWith('generate_scene_thumbnail', { sceneId: 'scene1' });
  });

  it('draws each scene', async () => {
    const b = bridge();
    scheduleSceneThumbnail(b as unknown as ModuleBridge, 'a');
    scheduleSceneThumbnail(b as unknown as ModuleBridge, 'b');
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS);
    expect(b.send).toHaveBeenCalledTimes(2);
  });

  it('does nothing without a module that serves the command', async () => {
    const old = bridge({ supports: false });
    const gone = bridge({ connected: false });
    scheduleSceneThumbnail(old as unknown as ModuleBridge, 'x');
    scheduleSceneThumbnail(gone as unknown as ModuleBridge, 'x');
    scheduleSceneThumbnail(null, 'x');
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS * 2);
    expect(old.send).not.toHaveBeenCalled();
    expect(gone.send).not.toHaveBeenCalled();
  });

  it('only logs a failed draw', async () => {
    const b = bridge();
    b.send.mockRejectedValueOnce(new Error('boom'));
    scheduleSceneThumbnail(b as unknown as ModuleBridge, 'fails');
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS);
    expect(b.send).toHaveBeenCalledTimes(1);
  });

  it('thenThumbnail schedules the named scene, or the active one', async () => {
    const b = bridge();
    const c = client([{ _id: 'active1', active: true }]);
    expect(await thenThumbnail(Promise.resolve('ok'), b as unknown as ModuleBridge, {}, c)).toBe(
      'ok',
    );
    await thenThumbnail(
      Promise.resolve('ok'),
      b as unknown as ModuleBridge,
      { sceneId: 'named' },
      c,
    );
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS);
    expect(b.send.mock.calls.map((call) => call[1])).toEqual([
      { sceneId: 'active1' },
      { sceneId: 'named' },
    ]);
  });

  it('thenThumbnail schedules nothing when the tool fails', async () => {
    const b = bridge();
    await expect(
      thenThumbnail(
        Promise.reject(new Error('nope')),
        b as unknown as ModuleBridge,
        { sceneId: 's' },
        client(),
      ),
    ).rejects.toThrow('nope');
    await vi.advanceTimersByTimeAsync(THUMBNAIL_DEBOUNCE_MS);
    expect(b.send).not.toHaveBeenCalled();
  });
});

describe('generate_scene_thumbnail', () => {
  it('draws the active scene when none is named', async () => {
    const b = bridge();
    const result = await handleGenerateSceneThumbnail(
      {},
      client([{ _id: 'active1', active: true }]),
      b as unknown as ModuleBridge,
    );
    expect(b.send).toHaveBeenCalledWith('generate_scene_thumbnail', { sceneId: 'active1' });
    expect(result.content[0].text).toContain('Thumbnail Generated');
  });

  it('says when there is nothing to draw', async () => {
    const b = bridge({ result: { thumb: null, reason: 'nothing to draw' } });
    const result = await handleGenerateSceneThumbnail(
      { sceneId: 'empty' },
      client(),
      b as unknown as ModuleBridge,
    );
    expect(result.content[0].text).toContain('No Thumbnail');
  });

  it('is refused while writes are disabled', async () => {
    await expect(
      handleGenerateSceneThumbnail(
        { sceneId: 's' },
        client([], false),
        bridge() as unknown as ModuleBridge,
      ),
    ).rejects.toThrow(/Write operations are disabled/);
  });
});
