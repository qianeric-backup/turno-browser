---
"turno-browser": patch
---

browser_login checks each field again as its value goes in: the field must still be in the document it was found in, whose own origin and the top-level page's are among the site's origins, and be of the kind its value goes into. Without humanize the check and the write are one step in the field's own document; with humanize each key is checked first. A sandboxed frame of the site's address is not filled, a field inside a web component's open shadow root is, and a form the page rebuilds in the same document after a profile is chosen is found again. When a check fails, browser_login writes nothing more, empties the fields it filled (a choice goes back to its option before), does not submit the form, and names the origins only. The username a passkey sign-in fills is checked the same way. A flow's keychain: parameters are not covered by this check.
