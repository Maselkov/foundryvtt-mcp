import { CommandRefusal } from '../refusal.js';

/** The documents this command creates, and whether each lives on a Scene. */
const CREATABLE = { Actor: { onScene: false }, Token: { onScene: true } };

/** Most documents one request creates. */
const MAX_DOCUMENTS = 100;

/**
 * Creates documents in this GM client, as a user creating them in FoundryVTT
 * would. The game system's client-side hooks run (`_preCreate`,
 * `_onCreate`): its default prototype tokens for actors, token sizes from
 * the actor, and so on. A create sent over the server socket skips them.
 *
 * @param {{ documentName: string, data: object[], parentUuid?: string }} params
 *   `parentUuid` is `Scene.<id>` for Tokens and absent for Actors.
 * @returns {Promise<{ created: object[] }>} the created documents' source data
 */
export async function createDocuments(params) {
  const { documentName, data, parentUuid } = params;
  const spec = CREATABLE[documentName];
  if (!spec) {
    throw new CommandRefusal(
      'unsupported-type',
      `create_documents creates ${Object.keys(CREATABLE).join(' and ')} documents, not ${documentName}`,
    );
  }
  if (!Array.isArray(data) || data.length === 0 || !data.every((d) => d && typeof d === 'object' && !Array.isArray(d))) {
    throw new Error('data must be a non-empty array of objects');
  }
  if (data.length > MAX_DOCUMENTS) {
    throw new CommandRefusal('too-many', `At most ${MAX_DOCUMENTS} documents per request; ${data.length} were given.`);
  }

  let parent = null;
  if (spec.onScene) {
    const sceneId = /^Scene\.([A-Za-z0-9]{16})$/.exec(parentUuid ?? '')?.[1];
    if (!sceneId) {
      throw new Error(`${documentName} needs parentUuid "Scene.<id>"`);
    }
    parent = game.scenes.get(sceneId);
    if (!parent) {
      throw new CommandRefusal('not-found', `Scene ${sceneId} not found`);
    }
  } else if (parentUuid) {
    throw new Error(`${documentName} is created at the top level, without parentUuid`);
  }

  const cls = getDocumentClass(documentName);
  const created = await cls.createDocuments(data, parent ? { parent } : {});
  // A hook may cancel a create: only the documents that exist are returned.
  return { created: created.filter(Boolean).map((doc) => doc.toObject()) };
}
