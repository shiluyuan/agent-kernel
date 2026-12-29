CREATE TABLE IF NOT EXISTS ak_host_v1_clock (
     owner_id TEXT PRIMARY KEY, revision BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS ak_host_v1_activity (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, activity_at BIGINT NOT NULL,
     page_key TEXT NOT NULL UNIQUE, through_seq BIGINT NOT NULL, attention BIGINT NOT NULL, pending TEXT NOT NULL,
     changed BIGINT NOT NULL, PRIMARY KEY(owner_id,session_id));
CREATE INDEX IF NOT EXISTS ak_host_v1_recent ON ak_host_v1_activity
     (owner_id,activity_at DESC,session_id);
CREATE TABLE IF NOT EXISTS ak_host_v1_views (
     owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, session_id TEXT NOT NULL,
     title TEXT, group_id TEXT, starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
     revision BIGINT NOT NULL DEFAULT 0, read_seq BIGINT NOT NULL DEFAULT 0,
     changed BIGINT NOT NULL, PRIMARY KEY(owner_id,actor_id,session_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_groups (
     owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, group_id TEXT NOT NULL,
     name TEXT, position BIGINT NOT NULL, revision BIGINT NOT NULL, changed BIGINT NOT NULL,
     PRIMARY KEY(owner_id,actor_id,group_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_origins (
     lease_key TEXT PRIMARY KEY, question_id TEXT NOT NULL, author_id TEXT,
     created_at BIGINT NOT NULL, first_seq BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS ak_host_v1_retired (
     lease_key TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(lease_key,seq));
CREATE TABLE IF NOT EXISTS ak_host_v1_details (
     lease_key TEXT NOT NULL, seq BIGINT NOT NULL, PRIMARY KEY(lease_key,seq));
CREATE TABLE IF NOT EXISTS ak_host_v1_turns (
     lease_key TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
     run_id TEXT NOT NULL, question_id TEXT NOT NULL, author_id TEXT, created_at BIGINT NOT NULL,
     anchor BIGINT NOT NULL, first_seq BIGINT NOT NULL, last_seq BIGINT NOT NULL,
     question TEXT NOT NULL, answer TEXT NOT NULL, message_id TEXT, version TEXT,
     status TEXT NOT NULL, calls TEXT NOT NULL, tool_count BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS ak_host_v1_questions ON ak_host_v1_turns
     (owner_id,session_id,anchor,first_seq);
CREATE INDEX IF NOT EXISTS ak_host_v1_attempts ON ak_host_v1_turns
     (question_id,first_seq);
CREATE INDEX IF NOT EXISTS ak_host_v1_turn_lookup ON ak_host_v1_turns (run_id);
CREATE TABLE IF NOT EXISTS ak_host_v1_memories (
    owner_id TEXT NOT NULL, actor_id TEXT NOT NULL, revision BIGINT NOT NULL,
    items TEXT NOT NULL, PRIMARY KEY (owner_id,actor_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_context_runs (
    lease_key TEXT PRIMARY KEY, actor_id TEXT NOT NULL, revision BIGINT NOT NULL,
    expires_at BIGINT);
CREATE TABLE IF NOT EXISTS ak_host_v1_receipt_queries (
    lease_key TEXT NOT NULL, operation_id TEXT NOT NULL, token TEXT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY(lease_key,operation_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_effects (
    effect TEXT PRIMARY KEY, lease_key TEXT NOT NULL, operation_id TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ak_host_v1_metrics (
    lease_key TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ak_host_v1_skill_drafts (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, draft_id TEXT NOT NULL,
    author_id TEXT NOT NULL, reviewer_id TEXT, state TEXT NOT NULL,
    revision TEXT NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY(owner_id,session_id,draft_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_results (
    lease_key TEXT NOT NULL, resource_id TEXT NOT NULL, version TEXT NOT NULL,
    name TEXT NOT NULL, media_type TEXT NOT NULL, bytes BIGINT NOT NULL,
    shareable INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(lease_key,resource_id,version));
CREATE INDEX IF NOT EXISTS ak_host_v1_run_lookup ON ak_host_v1_runs(run_id);
CREATE TABLE IF NOT EXISTS ak_host_v1_result_tasks (
    lease_key TEXT NOT NULL, task_id TEXT NOT NULL, required INTEGER NOT NULL,
    deadline_at BIGINT NOT NULL, status TEXT NOT NULL,
    result_ref TEXT, input_id TEXT, input_seq BIGINT, answer_ref TEXT,
    PRIMARY KEY(lease_key,task_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_answer_shares (
    share_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL,
    creator_id TEXT NOT NULL, recipient_id TEXT NOT NULL, lease_key TEXT NOT NULL,
    run_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, request_hash TEXT NOT NULL,
    files TEXT NOT NULL, snapshot TEXT NOT NULL, created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL, revoked_at BIGINT);
CREATE TABLE IF NOT EXISTS ak_host_v1_revisions (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL,
     source_session TEXT NOT NULL, source_run TEXT NOT NULL, source_version TEXT NOT NULL,
     kind TEXT NOT NULL, PRIMARY KEY(owner_id,session_id,run_id));
CREATE INDEX IF NOT EXISTS ak_host_v1_version_order ON ak_host_v1_turns(owner_id,session_id,question_id,first_seq);
CREATE TABLE IF NOT EXISTS ak_host_v1_queue_clock (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, stamp BIGINT NOT NULL,
     PRIMARY KEY (owner_id,session_id));
CREATE TABLE IF NOT EXISTS ak_host_v1_operations (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    request_id TEXT NOT NULL, signature TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL, run_id TEXT, lease_key TEXT, receipt TEXT NOT NULL,
    body TEXT, reserved TEXT UNIQUE, created BIGINT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY(owner_id,session_id,actor_id,request_id));
CREATE INDEX IF NOT EXISTS ak_host_v1_waiting ON ak_host_v1_operations (state,created);
CREATE INDEX IF NOT EXISTS ak_host_v1_dispatch ON ak_host_v1_operations (lease_key,state);
CREATE INDEX IF NOT EXISTS ak_host_v1_live_inbox ON ak_host_v1_operations
    (owner_id,session_id,actor_id,run_id,created,request_id)
    WHERE kind='injection' AND state IN ('submitted','deferred');
CREATE INDEX IF NOT EXISTS ak_host_v1_queue_head ON ak_host_v1_operations
    (owner_id,session_id,created,actor_id,request_id) WHERE state='queued';
CREATE INDEX IF NOT EXISTS ak_host_v1_run_identity ON ak_host_v1_runs
    (owner_id,session_id,run_id);
