-- No raw runtime frames, tool inputs or user responses are retained.
CREATE TABLE ak_rust_v1_turn (
    lease_key TEXT PRIMARY KEY, writer TEXT NOT NULL, start_cursor INTEGER NOT NULL,
    phase INTEGER NOT NULL DEFAULT 0, native_outcome TEXT, bound_id TEXT,
    incomplete INTEGER NOT NULL DEFAULT 0, route TEXT);
CREATE TABLE ak_rust_v1_offers (
    lease_key TEXT NOT NULL, request_id TEXT NOT NULL, kind TEXT NOT NULL,
    cursor INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    client_id TEXT, answer_hash TEXT,
    PRIMARY KEY (lease_key, request_id), UNIQUE (lease_key, client_id));
CREATE TABLE ak_rust_v1_observed (
    lease_key TEXT NOT NULL, call_id TEXT NOT NULL,
    PRIMARY KEY (lease_key, call_id));
CREATE TABLE ak_rust_v1_revisions (
    lease_key TEXT NOT NULL, kind TEXT NOT NULL, entity TEXT NOT NULL, revision INTEGER NOT NULL,
    PRIMARY KEY (lease_key, kind, entity));
CREATE TABLE ak_rust_v1_effects (
    owner_id TEXT NOT NULL, boundary TEXT NOT NULL, effect_id TEXT NOT NULL,
    intent_hash TEXT NOT NULL, lease_key TEXT NOT NULL, operation_id TEXT NOT NULL,
    PRIMARY KEY (owner_id, boundary, effect_id), UNIQUE (lease_key, operation_id));
CREATE TABLE ak_rust_v1_effect_refs (
    lease_key TEXT NOT NULL, operation_id TEXT NOT NULL,
    owner_id TEXT NOT NULL, boundary TEXT NOT NULL, effect_id TEXT NOT NULL,
    PRIMARY KEY (lease_key, operation_id));
CREATE INDEX ak_rust_v1_effect_lookup ON ak_rust_v1_effect_refs(owner_id, boundary, effect_id);
