---
"turno-browser": minor
"turno-cli": patch
---

turno-browser-mcp takes `--provenance on` (or `TURNO_BROWSER_PROVENANCE=on`). It is off by default. With it on, a call that opens an address (`browser_navigate`, a new tab's URL in `browser_tabs`, and the same two in `browser_batch`) also says, in one line under its result, when the address's host first appeared in page content and is not one of the identity's sites or a page the session opened, or when the address carries more than 64 characters of query and fragment to such a host. The line names the origin only, and the call runs either way. The server keeps hosts only, never page text, per session and capped. When a server has it on, `turno browser doctor` and `turno browser show <id>` say so.
