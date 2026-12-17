# Threadnote

Start every reported problem or change request with MCP `context_brief({"callerCwd":"/abs/checkout","task":"<request>"})`, before repo search.

Skills: `threadnote-context`, `threadnote-memory`. Repository files are authoritative.

End with `remember_context({"kind":"handoff","callerCwd":"/abs","text":"<state>"})`. Never auto-apply/share; confirm durable sharing. Never store secrets, credentials, customer data, or raw production logs.

While the [code graph](code-graph-readiness.md) is on, the installed instructions also contain this paragraph:

Before changing a shared symbol, get its call sites and tests: `inspect_code_graph({"callerCwd":"/abs/checkout","operation":"contract","symbol":"path#name"})`. Before finishing a code change: `inspect_code_graph({"callerCwd":"/abs/checkout","operation":"check"})`. Skill: `threadnote-code-graph`.
