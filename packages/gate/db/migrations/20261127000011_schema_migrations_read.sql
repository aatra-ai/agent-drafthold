-- migrate:up
-- M15 review: the app role reads which migrations are applied, so a gate started on an old schema refuses to
-- run (drafthold serve/worker check this at startup) even when it connects with a login that is not the owner.
-- schema_migrations exists before any migration runs (dbmate and drafthold migrate both create it first).
GRANT SELECT ON schema_migrations TO gate_app;

-- migrate:down
REVOKE SELECT ON schema_migrations FROM gate_app;
