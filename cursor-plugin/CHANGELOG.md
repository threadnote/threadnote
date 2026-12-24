# Changelog

## 1.8.0

- Tell agents of the remote team memory server what to do after a write that the rights of the person do not allow.
- Tell them what a proposed memory is, and that it is not stored until a person merges its branch.
- Tell them to ask for the memories of a file, by its path and repository address, before the first change of the file.

## 1.7.0

- Tell agents of the remote team memory server when to recall again, when to save a decision, and what to do after a
  refused write.

## 1.6.0

- Name only tools that the local server and the remote team memory server both have: start with `recall_context` instead
  of `context_brief`.
- Remove the code graph section from the `threadnote-team-memory` skill.

## 1.5.0

- Remove the code-graph calls and skill from the always-applied rule; the code graph is now off by default.

## 1.4.0

- Name the exact first `context_brief`, contract and check calls in the always-applied rule.

## 1.3.0

- Start every reported problem or change request with `context_brief`, before repository search.

## 1.2.0

- Add the `threadnote-team-memory` skill for agents that use the remote team memory server through the `threadnote`
  MCP Gateway entry.

## 1.1.0

- Replace the dense always-applied rule with the compact Threadnote skill bootstrap.
- Keep the Marketplace rule compatible with host-specific MCP and user-level skill installation.

## 1.0.2

- Explain memory-to-code citation capture, exact-current graph requirements, and legacy-memory freshness.
- Restore compact recall, code-graph, Workset, and handoff guidance across installed agent surfaces.

## 1.0.1

- Clarify how agents use published Workset generations for bounded cross-repository evidence.
- Condense the always-applied rule and remove issue-reporting workflow details.

## 1.0.0

- Add an always-applied Cursor rule with the complete Threadnote agent instructions.
- Add a self-contained Marketplace logo with the canonical Threadnote mark on a dark background plate.
- Document the separate, user-specific Cursor MCP setup and doctor verification flow.
- Distribute the plugin through Cursor's public or team Marketplace without local-plugin injection by the Threadnote CLI.
