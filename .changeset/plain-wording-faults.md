---
"@drafthold/gate": patch
"@drafthold/ui": patch
---

`drafthold config check` and the startup log now warn when a deny rule's reason is not shown to agents because of its wording. The draft page says "Set by your operator" only for a risk the config sets, and "Worked out by Drafthold" for the others.
