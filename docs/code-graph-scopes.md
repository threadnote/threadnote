# Scoped code graphs in large monorepos

In a large monorepo you usually work in one part of the repository. A scoped graph indexes only that part and the
components it depends on. It builds faster, uses less disk, and keeps agent results in that part of the repository.

## Set up with a scope

`threadnote setup` builds the code graph for the working directory. If the repository has no configured scope, setup
indexes the full repository. To index only one part, give setup the scope:

```sh
cd /path/to/monorepo
threadnote setup claude --graph-root src/vs/editor          # preview
threadnote setup claude --graph-root src/vs/editor --apply
```

- `--graph-root` saves a scope and indexes only that scope. The scope name is the last folder of the first root
  (`editor` here); give another name with `--graph-project <name>`. Repeat `--graph-root` for more roots.
- If a project with that name already has other roots, setup stops. To replace its roots, name it with
  `--graph-project`.
- `--graph-project <name>` alone selects a scope that is already configured.
- Without these flags, setup uses the scope that covers the working directory. At the repository root of a repository
  with several scopes, setup stops before it changes anything and lists the scopes; pass `--graph-project <name>`.
- `setup --undo` removes the manifest only if setup created it. A scope that setup added to an existing manifest
  stays; remove it with `threadnote project delete <name> --confirm`.

You can also configure a scope without setup, then index it:

```sh
threadnote graph scope set editor --root src/vs/editor
threadnote graph scope preview editor
threadnote graph index --project editor
```

- `--root` is a repository-relative component root. A component is a package, a tsconfig, a Bazel target or a
  similar build unit that Threadnote discovers. Repeat `--root` to add more roots to one scope.
- The scope also contains the components that its roots depend on (`--closure dependencies`).
- `--include <path>` adds a path that no component covers.
- `graph scope set` prints how many files the scope covers. When a root matches no component, it prints a warning with
  the nearest component and source roots.
- When the root is a source folder of a larger component (for example a folder in the `include` list of a tsconfig at
  a higher level), the scope contains the source folders of that component, not every file below the tsconfig.

## Select the scope

Commands and agent tools select a scope from the working directory:

- With one configured scope, every folder of the repository uses that scope.
- With several scopes, a folder inside one scope root uses that scope.
- At the repository root, or in a folder that no scope covers, a context brief, the pre-finish check and contract
  evidence select the project from the paths in the request. The output names the project and the path. The rules are
  [below](#select-from-the-request).
- If the paths do not select one project, Threadnote does not guess. It lists the projects and asks you to select one
  with `--project <name>` (the MCP tools take `project`). The CLI also prints the command for each project.
- Other commands, such as `graph query` and `graph index`, do not use paths to select a scope.
- `threadnote graph status` at the repository root shows each scope: its roots, its ready snapshot, and the index
  command if the snapshot is missing or stale. With `--json` you must select one scope.
- A project name that cannot be used (no project list exists, the name is not configured, or the project belongs to
  another repository) is refused. Nothing is indexed, and the error names the command to create or list projects.
  `project create` and `graph scope set` create the project list if it does not exist.
- A context brief also uses its project name to select memories. If no project list exists, the name is only a memory
  label, and the brief reads the full-repository graph.
- To keep a full-repository graph next to the scopes, create a project without a scope:
  `threadnote project create <name> --path <repository>`.
- A scope selects code only. Memories stay with the repository: a context brief or `recall_context` with the scope as
  its project recalls the repository's memories and the memories stored under the scope name. Only a project without a
  scope limits memory recall to that project.

### Select from the request

| Request           | Paths that select the project, in this order                                            |
| ----------------- | --------------------------------------------------------------------------------------- |
| Context brief     | The code refs, then paths in the task, then files whose text matches the task.          |
| Pre-finish check  | The changed files.                                                                      |
| Contract evidence | The file in `--path` or in `--symbol path#symbol`. A symbol without a path is not used. |

- The first group that has a path decides. If that group does not select one project, Threadnote stops. It does not use
  a later group.
- A path in the task counts only if the file or folder exists, or if your changes deleted it.
- The project whose root is nearest to the file gets the file. A full-repository project, or a scope with the root `.`,
  is selected only when no other root contains any of the paths.
- A scope also covers the dependencies of its roots. A file that is only a dependency does not select a scope, because
  many scopes can use it.
- A brief in `resume` mode does not use text matches. If the text search does not finish and selects nothing, the error
  says so.

### Select for a memory citation

The project of a memory can be a graph project or only a name for memories. For each code reference of a memory:

1. If the memory project is a graph project, Threadnote uses that graph.
2. If not, the working directory (`callerCwd`) selects the project.
3. If the working directory selects none of several projects, the project that contains the cited file is used, with the
   same nearest-root rule as above. A `cgs_` reference uses the file of that symbol in the ready graphs.

- A full-repository project beside one scope is also a choice: outside the root of the scope, a file that the root does
  not contain uses the full-repository project.
- Cited files can be in several projects. Each citation then comes from the project of its file. All of those graphs
  must be ready: a save for later can have the files of only one project.
- A file that no root contains is an error that lists the projects. Set the project, or run the command in a folder of
  the project that covers the file. No reference is dropped.
- The output names the graph project: `Code citations: graph project <name>.` If the memory project is no graph project,
  the same line says so, for example `Code citations: graph project alpha ("mono" is only a memory label).` Use this to
  find a misspelled name. A failed save gives the same note. There is no note in a repository without a configured
  project.
- Later reads validate a citation with the project that captured it, from each folder of the repository.

## Change or remove a scope

- To widen a scope, run `graph scope set` again with all of its roots, then `graph index --project <name>`. Files that
  did not change are reused.
- `threadnote graph scope clear <name> --confirm` removes the scope and keeps the project.
- `threadnote project delete <name> --confirm` removes the project and its scope.
- `threadnote graph diagnostics --cwd <repository>` shows the indexed views of the repository and a clean-up command
  for a view whose folder is missing.

## Limits

- Results come only from the selected scope. A symbol outside the scope is not in the graph; select or add a scope
  that contains it.
- Each scope has its own snapshot and its own embedding vectors. Files that two scopes share are extracted once.
