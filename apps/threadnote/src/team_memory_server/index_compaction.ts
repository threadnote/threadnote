import {Database} from 'bun:sqlite';
import {
  Array as EffectArray,
  Effect,
  FileSystem,
  Option,
  Path,
  Record as EffectRecord,
  Schema,
  String as EffectString,
} from 'effect';
import {recallIndexDatabaseFilename} from '@threadnote/recall/index';

/** The index compaction of a purge failed. The message is a fixed code: a database error can name a memory. */
export class IndexCompactionError extends Schema.TaggedError<IndexCompactionError, {readonly brand: unique symbol}>()(
  'IndexCompactionError',
  {message: Schema.String},
) {}

const BUSY_TIMEOUT_MILLISECONDS = 5000;
/** The most bytes that one statement writes over free pages. */
const FILLER_BYTES = 4 * 1024 * 1024;

const Pointer = Schema.fromJsonString(Schema.Struct({database: Schema.String}));
const decodePointer = Schema.decodeUnknownOption(Pointer);

const tables = (database: Database, where: string) =>
  EffectArray.map(
    database
      .query<{readonly name: string}, []>(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${where}`)
      .all(),
    row => row.name,
  );

/** The URIs of a lexical index that `isPurged` selects. */
const purgedDocuments = (database: Database, isPurged: (uri: string) => boolean) =>
  tables(database, "name = 'documents'").length === 0
    ? []
    : EffectArray.filter(
        EffectArray.map(database.query<{readonly uri: string}, []>('SELECT uri FROM documents').all(), row => row.uri),
        isPurged,
      );

/**
 * A vector index keeps no text in its ready rows, but the rows that prepare the next generation hold the text of each
 * memory until it is embedded, which never ends without a model. Each building generation whose preparation names a
 * purged memory starts again: the next embedding pass prepares it from the store, which no longer has the memory. A
 * ready generation is in use and keeps its target, which holds its job; only its text rows go, and its cleanup ends.
 */
const dropPreparedText = (database: Database, isPurged: (uri: string) => boolean): boolean => {
  if (tables(database, "name = 'idle_recall_targets'").length === 0) return false;
  const names = new Set<string>();
  const collect = (table: string, uri: string) => {
    if (tables(database, `name = '${table}'`).length === 0) return;
    for (const row of database
      .query<{readonly generation: string; readonly uri: string | null}, []>(
        `SELECT DISTINCT generation, ${uri} AS uri FROM ${table}`,
      )
      .all())
      if (row.uri !== null && isPurged(row.uri)) names.add(row.generation);
  };
  collect('idle_recall_chunks', 'uri');
  collect('idle_recall_metadata', "json_extract(candidate_json, '$.uri')");
  collect('idle_recall_documents', "json_extract(candidate_json, '$.uri')");
  for (const generation of names) {
    const ready = database
      .query<{readonly state: string}, [string]>(
        "SELECT state FROM vector_generations WHERE generation = ? AND state = 'ready'",
      )
      .all(generation);
    if (ready.length === 0) {
      database.query('DELETE FROM idle_recall_targets WHERE generation = ?').run(generation);
      database.query("DELETE FROM vector_generations WHERE generation = ? AND state = 'building'").run(generation);
      continue;
    }
    for (const table of ['idle_recall_chunks', 'idle_recall_metadata', 'idle_recall_documents'])
      if (tables(database, `name = '${table}'`).length > 0)
        database.query(`DELETE FROM ${table} WHERE generation = ?`).run(generation);
  }
  return names.size > 0;
};

const quoted = (name: string) => `"${EffectString.replaceAll('"', '""')(name)}"`;

/**
 * Writes every row of the plain tables again, so no page in use keeps the bytes of a row that a connection without
 * `secure_delete` deleted. The emptied pages are zeroed, the rows go back in the same order, and the triggers, which
 * count the changes of the index, do not run. `VACUUM` would do the same, but it makes the file smaller. The tables of
 * an FTS5 index hold trigrams, no text; `optimize` writes them again.
 */
const rewriteRows = (database: Database) => {
  const triggers = database
    .query<{readonly name: string; readonly sql: string}, []>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'",
    )
    .all();
  const plain = database
    .query<{readonly name: string}, []>(
      "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite^_%' ESCAPE '^'",
    )
    .all();
  database.run('PRAGMA foreign_keys = OFF');
  database
    .transaction(() => {
      for (const trigger of triggers) database.run(`DROP TRIGGER ${quoted(trigger.name)}`);
      for (const table of plain) {
        const name = quoted(table.name);
        database.run(`CREATE TABLE threadnote_purge_rows AS SELECT * FROM ${name}`);
        database.run(`DELETE FROM ${name}`);
        database.run(`INSERT INTO ${name} SELECT * FROM threadnote_purge_rows`);
        database.run('DROP TABLE threadnote_purge_rows');
      }
      for (const trigger of triggers) database.run(trigger.sql);
    })
    .immediate();
};

/**
 * Removes deleted text from the pages of one index database, whatever `secure_delete` the connections had that deleted
 * it, and never makes the file smaller, because a reader can have it mapped. Deleted trigrams stay in an FTS5 index
 * until it is optimized, the free pages keep their bytes until they are written again, and so do the gaps in the pages
 * that other rows use.
 */
const overwriteDeleted = (database: Database) => {
  database.run('PRAGMA secure_delete = ON');
  for (const table of tables(database, "sql LIKE 'CREATE VIRTUAL TABLE%fts5%'"))
    database.run(`INSERT INTO "${table}"("${table}") VALUES('optimize')`);
  const pragma = (name: string) =>
    Number(EffectRecord.values(database.query<Record<string, unknown>, []>(`PRAGMA ${name}`).get() ?? {})[0] ?? 0);
  const free = pragma('freelist_count') * pragma('page_size');
  if (free > 0)
    database.transaction(() => {
      database.run('CREATE TABLE threadnote_purge_filler (content BLOB)');
      const insert = database.query('INSERT INTO threadnote_purge_filler VALUES (zeroblob(?))');
      for (let left = free; left > 0; left -= FILLER_BYTES) insert.run(Math.min(left, FILLER_BYTES));
      database.run('DROP TABLE threadnote_purge_filler');
    })();
  rewriteRows(database);
};

/** Moves the log into the file. A reader can hold the log; then the old pages are still there, and the purge tries again. */
const checkpointLog = (database: Database) => {
  const checkpoint = database.query<{readonly busy: number}, []>('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if (checkpoint?.busy === 1) throw IndexCompactionError.make({message: 'index-checkpoint-busy'});
};

/**
 * Compacts every recall index database of a data home after a purge, so neither the databases nor the snapshot copies
 * of them hold the text of a memory that `isPurged` selects by URI. `refresh` first updates the index of each such
 * memory that a database still lists. A lexical database that no pointer names is an old generation: it is removed
 * when it lists a purged memory. The current one must not list it; otherwise the compaction fails, and the purge
 * tries again. `rewritten` keeps the databases that are done up to their checkpoint between the tries of one purge: the
 * rewrite blocks the process for the time that it takes, so a busy checkpoint does not repeat it. `hadPurged` selects
 * the same memories and also one that exists again: an old generation that lists it can have its purged text, so it is
 * removed too, and the rows that prepare its vectors can have it, so their generation starts again. `refresh` must have
 * updated such a memory before. `afterRewrite` removes every old generation and starts every vector build again, because
 * a rewrite of the history does not tell which memories had a purged text.
 */
export const compactTeamMemoryIndexes = Effect.fnUntraced(function* (
  home: string,
  isPurged: (uri: string) => boolean,
  refresh: (uris: readonly string[]) => Effect.Effect<unknown, unknown>,
  rewritten: Set<string> = new Set(),
  hadPurged: (uri: string) => boolean = isPurged,
  afterRewrite = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const open = <A>(file: string, use: (database: Database) => A) =>
    Effect.try({
      catch: error =>
        Schema.is(IndexCompactionError)(error)
          ? error
          : IndexCompactionError.make({message: 'index-compaction-failed'}),
      try: () => {
        const database = new Database(file, {create: false, readwrite: true});
        try {
          database.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MILLISECONDS}`);
          database.run('PRAGMA foreign_keys = ON');
          return use(database);
        } finally {
          database.close();
        }
      },
    });
  const compact = (file: string, changed: (database: Database) => boolean) =>
    open(file, database => {
      if (changed(database) || !rewritten.has(file)) {
        overwriteDeleted(database);
        rewritten.add(file);
      }
      checkpointLog(database);
    });
  const databases = (index: 'lexical' | 'vectors') =>
    Effect.map(
      fs
        .readDirectory(path.join(home, 'indexes', index), {recursive: true})
        .pipe(Effect.orElseSucceed(() => [] as string[])),
      files =>
        EffectArray.flatMap(files, file =>
          EffectString.endsWith('.sqlite')(file) ? [path.join(home, 'indexes', index, file)] : [],
        ),
    );
  const lexicalRoot = path.join(home, 'indexes', 'lexical');
  /**
   * The databases in use: those that a pointer names, and the first one of a scope without a pointer. Undefined without
   * any pointer, when every database can be in use.
   */
  const current = Effect.gen(function* () {
    const named = new Set<string>();
    const entries = yield* fs.readDirectory(lexicalRoot).pipe(Effect.orElseSucceed(() => [] as string[]));
    for (const entry of entries) {
      if (!EffectString.endsWith('.pointer.json')(entry)) continue;
      const pointer = decodePointer(yield* fs.readFileString(path.join(lexicalRoot, entry)));
      if (Option.isNone(pointer)) return undefined;
      named.add(path.join(lexicalRoot, ...EffectString.split(/[\\/]/u)(pointer.value.database)));
    }
    if (named.size === 0) return undefined;
    for (const name of EffectArray.map([false, true], recallIndexDatabaseFilename))
      if (!entries.includes(EffectString.replace(/\.sqlite$/u, '.pointer.json')(name)))
        named.add(path.join(lexicalRoot, name));
    return named;
  });

  const listed = new Set<string>();
  for (const file of yield* databases('lexical'))
    for (const uri of yield* open(file, database => purgedDocuments(database, isPurged))) {
      listed.add(uri);
      rewritten.delete(file);
    }
  if (listed.size > 0) yield* refresh([...listed]);

  for (const file of yield* databases('lexical')) {
    const suspects = yield* open(file, database => purgedDocuments(database, hadPurged));
    const named = afterRewrite || suspects.length > 0 ? yield* current : undefined;
    if (EffectArray.some(suspects, isPurged) && (named === undefined || named.has(file)))
      return yield* IndexCompactionError.make({message: 'index-lists-purged-memory'});
    if (named !== undefined && !named.has(file)) {
      for (const suffix of ['', '-wal', '-shm']) yield* fs.remove(`${file}${suffix}`, {force: true});
      continue;
    }
    yield* compact(file, () => false);
  }
  for (const file of yield* databases('vectors'))
    yield* compact(file, database => dropPreparedText(database, afterRewrite ? () => true : hadPurged));
});
