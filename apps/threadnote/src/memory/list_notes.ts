import {Array as EffectArray, Console, Effect, Order} from 'effect';
import * as EffectString from 'effect/String';
import {isAgentArtifactUri} from '@threadnote/memory/document';
import {isSystemMemoryPath} from '@threadnote/memory/local-path';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/store/resource-segment';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import type {ListOptions} from '../types.js';
import {parsePositiveInteger} from '../utils.js';
import {attemptSync, resourceStoreLocation} from './migrations.js';

const DEFAULT_LIMIT = 100;

/** An archived note has the address `memories/<kind folder>/archived/...`. A shared team can have this name too. */
const isArchived = (uri: string, root: string) =>
  /^(?!shared\/)[^/]+\/archived\//u.test(EffectString.slice(root.length + 1)(uri));

export const notesRoot = (config: RuntimeConfig) => `threadnote://user/${uriSegment(config.user)}/memories`;

export const isNote = (uri: string, root: string) => {
  const segments = EffectString.split('/')(EffectString.slice(root.length + 1)(uri));
  return (
    EffectString.startsWith(`${root}/`)(uri) &&
    // A file at the root of a shared team is a repository file, for example its README.
    segments.length > (segments[0] === 'shared' ? 3 : 1) &&
    EffectString.endsWith('.md')(uri) &&
    !EffectString.endsWith('.summary.md')(uri) &&
    !isSystemMemoryPath(segments) &&
    !isAgentArtifactUri(uri)
  );
};

/** `threadnote list` without an address: the personal and shared notes of this user. */
export const runListNotes = Effect.fn('memory.listNotes')(function* (config: RuntimeConfig, options: ListOptions) {
  const root = notesRoot(config);
  if (options.dryRun === true) {
    yield* Console.log(`Would list the notes below ${root}`);
    return;
  }
  const limit =
    options.nodeLimit === undefined
      ? DEFAULT_LIMIT
      : yield* attemptSync(() => parsePositiveInteger(options.nodeLimit!, 'node limit'));
  const store = yield* ResourceStore;
  const entries = yield* store
    .list(resourceStoreLocation(config), root, {recursive: true})
    .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
  const notes = EffectArray.sort(
    EffectArray.filter(entries, entry => entry.type === 'file' && isNote(entry.uri, root)),
    Order.mapInput(Order.Boolean, ({uri}: {readonly uri: string}) => isArchived(uri, root)),
  );
  const addresses = EffectArray.map(notes.slice(0, limit), note => note.uri);
  if (options.simple === true) {
    if (addresses.length > 0) yield* writeFinalCliOutput(EffectArray.join(addresses, '\n'));
    return;
  }
  if (notes.length === 0) {
    yield* writeFinalCliOutput('No notes are stored yet. Save one with: threadnote remember "text"');
    return;
  }
  yield* writeFinalCliOutput(
    EffectArray.join(
      [
        `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}${
          addresses.length < notes.length
            ? `; ${addresses.length} shown. Show more with --node-limit ${notes.length}, or find one with threadnote recall "text".`
            : '. Read one with: threadnote read <address>'
        }`,
        ...EffectArray.map(addresses, uri => (isArchived(uri, root) ? `${uri} (archived)` : uri)),
      ],
      '\n',
    ),
  );
});
