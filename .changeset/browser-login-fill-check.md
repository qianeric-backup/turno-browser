---
"turno-browser": patch
---

browser_login checks each field again right before its value goes in, and before every key when humanize types it: the field must still be in the document its frame showed, on one of the site's origins, in a page on one of them, and a value that goes in at the focus must have the field holding it. When a check fails, the fields filled so far are emptied, nothing is submitted, and the error names the origins only. The username a passkey sign-in fills is checked the same way.
