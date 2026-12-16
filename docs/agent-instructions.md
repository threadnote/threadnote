# Threadnote

Start every reported problem or change request with MCP `context_brief({"callerCwd":"/abs/checkout","task":"<request>"})`, before repo search.

Before changing a shared symbol, get its call sites and tests: `inspect_code_graph({"callerCwd":"/abs/checkout","operation":"contract","symbol":"path#name"})`. Before finishing a code change: `inspect_code_graph({"callerCwd":"/abs/checkout","operation":"check"})`.

Skills: `threadnote-context` (and CLI fallback), `threadnote-code-graph`, `threadnote-memory`. Repository files are authoritative.

End with private `remember_context(kind=handoff)`. Never auto-apply/share proposals; confirm durable sharing. Never store secrets, credentials, customer data, or raw production logs.
