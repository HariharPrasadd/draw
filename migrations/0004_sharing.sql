-- Link sharing: 'none' (private), 'view' (anyone with the link can view) or 'edit' (anyone with
-- the link can view, and signed-in people can also edit). The token is the secret part of the URL;
-- resetting it is how an owner revokes every link handed out so far.
ALTER TABLE boards ADD COLUMN link_access TEXT NOT NULL DEFAULT 'none' CHECK (link_access IN ('none', 'view', 'edit'));
ALTER TABLE boards ADD COLUMN link_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS boards_link_token_idx ON boards (link_token) WHERE link_token IS NOT NULL;

-- Optimistic concurrency: every save names the version it was based on, so two people saving the
-- same drawing merge instead of silently overwriting each other.
ALTER TABLE boards ADD COLUMN scene_version INTEGER NOT NULL DEFAULT 0;

-- People a drawing is shared with, keyed by numeric GitHub ID so an invite works before the person
-- has ever signed in here and survives them renaming their GitHub account.
CREATE TABLE IF NOT EXISTS board_members (
  board_id TEXT NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  github_id INTEGER NOT NULL,
  github_login TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'editor')),
  invited_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (board_id, github_id)
);

CREATE INDEX IF NOT EXISTS board_members_github_idx ON board_members (github_id);
