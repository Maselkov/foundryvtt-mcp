import { describe, expect, it, vi } from 'vitest';
import { bridgeDocumentCreator } from '../bridge-document-creator.js';
import type { ModuleBridge } from '../module-bridge.js';

function bridge(opts: { connected?: boolean; supports?: boolean; reply?: unknown } = {}) {
  return {
    isConnected: vi.fn(() => opts.connected ?? true),
    supports: vi.fn(() => opts.supports ?? true),
    send: vi.fn(async () => opts.reply ?? { created: [{ _id: 'abcdefghijklmnop', name: 'A' }] }),
  };
}

describe('bridgeDocumentCreator', () => {
  it('sends create_documents and returns the created data', async () => {
    const b = bridge();
    const create = bridgeDocumentCreator(() => b as unknown as ModuleBridge);
    await expect(create('Token', [{ actorId: 'x' }], 'Scene.sceneAAAAAAAAAAA')).resolves.toEqual([
      { _id: 'abcdefghijklmnop', name: 'A' },
    ]);
    expect(b.supports).toHaveBeenCalledWith('create_documents');
    expect(b.send).toHaveBeenCalledWith('create_documents', {
      documentName: 'Token',
      data: [{ actorId: 'x' }],
      parentUuid: 'Scene.sceneAAAAAAAAAAA',
    });
  });

  it('sends no parentUuid for an actor', async () => {
    const b = bridge();
    await bridgeDocumentCreator(() => b as unknown as ModuleBridge)('Actor', [{ name: 'A' }]);
    expect(b.send).toHaveBeenCalledWith('create_documents', {
      documentName: 'Actor',
      data: [{ name: 'A' }],
    });
  });

  it('answers null without a module, a connected one, or one that serves the command', async () => {
    for (const b of [null, bridge({ connected: false }), bridge({ supports: false })]) {
      const create = bridgeDocumentCreator(() => b as unknown as ModuleBridge | null);
      await expect(create('Actor', [{ name: 'A' }])).resolves.toBeNull();
      if (b) {
        expect(b.send).not.toHaveBeenCalled();
      }
    }
  });

  it('refuses an unexpected reply', async () => {
    const b = bridge({ reply: { created: [{ name: 'no id' }] } });
    await expect(
      bridgeDocumentCreator(() => b as unknown as ModuleBridge)('Actor', [{ name: 'A' }]),
    ).rejects.toThrow(/unexpected create_documents shape/);
  });
});
