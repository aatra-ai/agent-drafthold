# @aatra/core
Canonical JSON (RFC 8785), SHA-256 over it, and redaction that leans to hiding. Used by every Aatra tool, so the same value gives the same hash everywhere. No dependencies.

```ts
canonicalJson({ b: 1, a: 2 });  // {"a":2,"b":1}
hashJson({ b: 1, a: 2 });       // SHA-256 of that text
redact({ api_key: "x" });       // { api_key: "[REDACTED]" }
```
