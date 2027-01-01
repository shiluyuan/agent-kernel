CREATE TABLE IF NOT EXISTS ak_host_v1_sessions (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    title TEXT NOT NULL, cursor_seq BIGINT NOT NULL DEFAULT 0,
    native_id TEXT, active_lease TEXT, touched BIGINT NOT NULL,
    lease_ms BIGINT CHECK (lease_ms BETWEEN 1 AND 86400000),
    PRIMARY KEY (owner_id, session_id));
CREATE INDEX IF NOT EXISTS ak_host_v1_expiry
    ON ak_host_v1_sessions(touched) WHERE active_lease IS NOT NULL;
CREATE INDEX IF NOT EXISTS ak_host_v1_deadline
    ON ak_host_v1_sessions((touched + COALESCE(lease_ms, 0))) WHERE active_lease IS NOT NULL;
CREATE TABLE IF NOT EXISTS ak_host_v1_native_resume (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    binding_hash TEXT NOT NULL, native_id TEXT,
    lease_key TEXT, through_seq BIGINT NOT NULL,
    PRIMARY KEY (owner_id, session_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_runs (
    lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    run_id TEXT NOT NULL, execution_id TEXT NOT NULL, epoch TEXT NOT NULL,
    request_id TEXT NOT NULL, input_hash TEXT NOT NULL, status TEXT NOT NULL,
    through_seq TEXT NOT NULL DEFAULT '0',
    UNIQUE (owner_id, session_id, request_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_sources (
    lease_key TEXT NOT NULL, source_seq TEXT NOT NULL, digest TEXT NOT NULL,
    PRIMARY KEY (lease_key, source_seq));
CREATE TABLE IF NOT EXISTS ak_host_v1_events (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    seq BIGINT NOT NULL, payload TEXT NOT NULL,
    PRIMARY KEY (owner_id, session_id, seq));
CREATE TABLE IF NOT EXISTS ak_host_v1_tools (
    lease_key TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL,
    status TEXT NOT NULL, result TEXT, PRIMARY KEY (lease_key, operation_id));

-- Durable event delivery is a projection of the authoritative event journal.
-- The unique scope/sequence key makes enqueue idempotent when a transaction
-- is retried after the business event has already committed.
CREATE TABLE IF NOT EXISTS ak_host_v1_outbox (
    outbox_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq BIGINT NOT NULL,
    topic TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts BIGINT NOT NULL DEFAULT 0,
    available_at BIGINT NOT NULL,
    claimed_by TEXT,
    claimed_at BIGINT,
    created_at BIGINT NOT NULL,
    UNIQUE (owner_id, session_id, seq));
CREATE INDEX IF NOT EXISTS ak_host_v1_outbox_ready
    ON ak_host_v1_outbox(status, available_at, owner_id, session_id, seq);
