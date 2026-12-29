-- Optional subsystem, initialized on first managed delegation. No raw
-- prompts, token credentials, tool payloads or private histories are stored.
CREATE TABLE IF NOT EXISTS ak_rust_v1_parents (
    parent_key TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    UNIQUE(owner_id, run_id)
);
CREATE TABLE IF NOT EXISTS ak_rust_v1_children (
    child_id TEXT PRIMARY KEY,
    parent_key TEXT NOT NULL,
    request_id TEXT NOT NULL,
    intent TEXT NOT NULL,
    role TEXT NOT NULL,
    run_id TEXT NOT NULL UNIQUE,
    reservation INTEGER NOT NULL,
    charged INTEGER,
    state TEXT NOT NULL,
    summary TEXT,
    expires_ms INTEGER NOT NULL,
    UNIQUE(parent_key, request_id),
    FOREIGN KEY (parent_key) REFERENCES ak_rust_v1_parents(parent_key)
);
