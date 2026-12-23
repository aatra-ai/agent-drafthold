-- migrate:up
-- M4 D6: a tool the upstream stops listing is kept (never deleted) and marked unlisted, so it cannot be
-- removed and re-added with a new definition to skip quarantine.
ALTER TABLE tools ADD COLUMN listed boolean NOT NULL DEFAULT true;
-- Code review round 11: when the last applied listing started (database clock), so a listing that started
-- earlier, from another process, is skipped instead of overwriting a newer one.
ALTER TABLE upstreams ADD COLUMN last_listing_at timestamptz;

-- migrate:down
ALTER TABLE upstreams DROP COLUMN last_listing_at;
ALTER TABLE tools DROP COLUMN listed;
