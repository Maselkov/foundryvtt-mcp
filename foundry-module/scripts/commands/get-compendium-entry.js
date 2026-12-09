import { CommandRefusal } from '../refusal.js';

/**
 * Reads one compendium document, found by id or by name (case-insensitive),
 * for the AI to read: its source data plus the pack's title and document
 * type. A missing pack or entry, or a name several entries share, is a
 * refusal.
 *
 * @param {{ packId: string, documentId?: string, name?: string }} params
 * @returns {Promise<{ packId: string, packLabel: string, documentName: string, document: object }>}
 */
export async function getCompendiumEntry(params) {
  const { packId, documentId, name } = params ?? {};
  if (!packId || (!documentId && !name)) {
    throw new Error('packId and a documentId or name are required');
  }
  const pack = game.packs.get(packId);
  if (!pack) {
    const known = game.packs.map((p) => p.collection).join(', ');
    throw new CommandRefusal('not-found', `Pack not found: ${packId}. Packs: ${known}`);
  }
  let id = documentId;
  if (!id) {
    const wanted = String(name).trim().toLowerCase();
    const matches = pack.index.filter((e) => e.name?.trim().toLowerCase() === wanted);
    if (matches.length > 1) {
      throw new CommandRefusal(
        'ambiguous',
        `${matches.length} entries in ${packId} are named "${name}": ${matches.map((e) => e._id).join(', ')}. Give documentId.`,
      );
    }
    if (matches.length === 0) {
      const near = pack.index
        .filter((e) => e.name?.toLowerCase().includes(wanted))
        .slice(0, 10)
        .map((e) => `${e.name} (${e._id})`);
      throw new CommandRefusal(
        'not-found',
        `No entry named "${name}" in ${packId}${near.length ? `. Close: ${near.join('; ')}` : ''}`,
      );
    }
    id = matches[0]._id;
  }
  const doc = await pack.getDocument(id);
  if (!doc) {
    throw new CommandRefusal('not-found', `Document not found in ${packId}: ${id}`);
  }
  return {
    packId: pack.collection,
    packLabel: pack.title,
    documentName: pack.documentName,
    document: doc.toObject(),
  };
}
