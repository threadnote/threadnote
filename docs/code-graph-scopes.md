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
- With several scopes, a folder inside one scope root uses that scope. At the repository root, or in a folder that no
  scope covers, Threadnote does not guess. It lists the configured scopes and asks you to select one with
  `--project <name>` (the MCP tools take `project`).
- To keep a full-repository graph next to the scopes, create a project without a scope:
  `threadnote project create <name> --path <repository>`.
- A scope selects code only. Memories stay with the repository: a context brief or `recall_context` with the scope as
  its project recalls the repository's memories and the memories stored under the scope name. Only a project without a
  scope limits memory recall to that project.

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
