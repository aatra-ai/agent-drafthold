---
"@drafthold/gate": patch
---

A `marker` no longer overwrites a field on edit tools: when a call does not have the marked argument, it is sent without it. If the outcome of such a call is unknown and the probe does not find it, it goes to the reconcile queue instead of being sent again automatically.
