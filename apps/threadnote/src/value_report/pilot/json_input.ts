import {fromPromise} from '@threadnote/platform/errors';
import {runtimeReadBoundedStableRegularFile} from '@threadnote/platform/system';

const MAX_JSON_BYTES = 4 * 1024 * 1024;

/** Reads one JSON file. It refuses a symbolic link, a file above 4 MiB, and a file that changes during the read. */
export const readBoundedJson = (file: string) =>
  fromPromise('read the pilot JSON', async (): Promise<unknown> =>
    JSON.parse(new TextDecoder().decode(await runtimeReadBoundedStableRegularFile(file, MAX_JSON_BYTES))),
  );
