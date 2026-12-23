# @aatra/audit-format
An append-only log where each event carries the hash of the one before it, and an export anyone can check without the database.

`hash = sha256(prevHash + canonicalJson(event without hash))`; the first `prevHash` is 64 zeros. An export is one canonical event per line, then `{"chainProof":{"tenantId","count","headHash"}}`. Keep the proof somewhere else: a chain rewritten from the start still verifies against its own proof.

The format is frozen by a test. A change needs a new version, or exports people already hold stop verifying.
