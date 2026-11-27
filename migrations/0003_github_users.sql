-- Accounts are created on first GitHub sign-in. The numeric GitHub ID is the stable identity;
-- the login name is kept only for display because users can rename themselves on GitHub.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id INTEGER NOT NULL UNIQUE,
  github_login TEXT NOT NULL,
  name TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT NOT NULL
);

-- Only a SHA-256 hash of each session token is stored, so a leaked database cannot be replayed as cookies.
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

ALTER TABLE boards ADD COLUMN owner_id TEXT REFERENCES users(id);
-- Byte counts back the per-user storage quota without re-reading scene or file contents.
ALTER TABLE boards ADD COLUMN scene_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE board_files ADD COLUMN size_bytes INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS boards_owner_updated_idx ON boards (owner_id, deleted_at, updated_at DESC);

UPDATE boards SET scene_bytes = length(CAST(scene_json AS BLOB));

-- Everything created before accounts existed belongs to the original owner (GitHub: HariharPrasadd).
INSERT OR IGNORE INTO users (id, github_id, github_login, created_at, last_login_at)
VALUES ('e7e8ef88-6318-402e-be28-50b457042b42', 137610971, 'HariharPrasadd', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

UPDATE boards SET owner_id = 'e7e8ef88-6318-402e-be28-50b457042b42' WHERE owner_id IS NULL;
