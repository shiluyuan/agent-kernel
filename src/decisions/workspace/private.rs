//! The single-owner store and encrypted turn store are synchronous SQLite
//! adapters. Statements run on a host-owned connection. Bind values, encryption
//! keys and result rows never enter the planner.
use serde_json::{Value, json};

pub fn records() -> Value {
    json!({
        "schema":"CREATE TABLE IF NOT EXISTS single_agent_records(
            scope TEXT NOT NULL, name TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(scope,name)
        ) WITHOUT ROWID",
        "get":{"read":"SELECT payload FROM single_agent_records WHERE scope=? AND name=?"},
        "run":{
            "erase":"DELETE FROM single_agent_records WHERE scope=? AND name=?",
            "write":"INSERT INTO single_agent_records VALUES(?,?,?) ON CONFLICT(scope,name) DO UPDATE SET payload=excluded.payload"
        }
    })
}

const SCHEMA: &str = "
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS single_retry(id INTEGER PRIMARY KEY CHECK(id=1),deadline INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS single_owner(id INTEGER PRIMARY KEY CHECK(id=1),owner TEXT NOT NULL,current TEXT NOT NULL,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS single_session(n INTEGER PRIMARY KEY,id TEXT UNIQUE,title TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS single_turn(n INTEGER PRIMARY KEY,id TEXT UNIQUE,session TEXT NOT NULL,
        request TEXT UNIQUE,input TEXT NOT NULL,answer TEXT,status TEXT NOT NULL,at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS single_history ON single_turn(session,n);
    CREATE UNIQUE INDEX IF NOT EXISTS single_active ON single_turn(status) WHERE status='running';
    CREATE TABLE IF NOT EXISTS single_note(id TEXT PRIMARY KEY,content TEXT NOT NULL,createdAt TEXT NOT NULL);
";

/// Guard and mutation run in the same immediate transaction. A page may read
/// during an active run. Writes require the session and the exact revision.
pub fn single() -> Value {
    json!({
        "schema": SCHEMA,
        "get": {
            "owner":"SELECT owner FROM single_owner WHERE id=1",
            "meta":"SELECT current AS sessionId,revision FROM single_owner WHERE id=1",
            "running":"SELECT id,request FROM single_turn WHERE status='running'",
            "cursor":"SELECT n FROM single_turn WHERE session=? AND id=?",
            "anchor":"SELECT n,input,status FROM single_turn WHERE session=? AND id=?",
            "deadline":"SELECT deadline FROM single_retry WHERE id=1",
            "request":"SELECT id,session,input FROM single_turn WHERE request=?",
            "input":"SELECT input FROM single_turn WHERE id=? AND session=? AND status='running'",
            "guard":"SELECT CASE
                WHEN NOT EXISTS(SELECT 1 FROM single_owner WHERE id=1 AND current=? AND revision=?) THEN 'STALE'
                WHEN ? AND EXISTS(SELECT 1 FROM single_turn WHERE status='running') THEN 'BUSY'
                END AS error"
        },
        "all":{
            "sessions":"SELECT id,title FROM single_session ORDER BY n DESC",
            "notes":"SELECT * FROM single_note ORDER BY createdAt DESC,id",
            "history":"WITH recent AS (
                    SELECT n FROM single_turn WHERE session=? AND status='succeeded' ORDER BY n DESC LIMIT 96
                ), opening AS (
                    SELECT n FROM single_turn WHERE session=? AND status='succeeded' ORDER BY n LIMIT 1
                )
                SELECT id,input,substr(answer,1,CASE WHEN n IN recent THEN 65536 ELSE 256 END) AS answer,
                    (SELECT count(*) FROM single_turn WHERE session=? AND status='succeeded') AS total
                FROM single_turn WHERE n IN (SELECT n FROM recent UNION SELECT n FROM opening) ORDER BY n",
            "turns":"SELECT id,input,answer,status,at FROM single_turn WHERE session=? AND n<? ORDER BY n DESC LIMIT ?"
        },
        "run":{
            "init":"INSERT INTO single_owner VALUES(1,?,?,0)",
            "create":"INSERT INTO single_session(id,title) VALUES(?,?)",
            "interrupt":"UPDATE single_turn SET status='interrupted' WHERE status='running'",
            "bump":"UPDATE single_owner SET revision=revision+1 WHERE id=1",
            "switch":"UPDATE single_owner SET revision=revision+1,current=? WHERE id=1 AND EXISTS(SELECT 1 FROM single_session WHERE id=?)",
            "defer":"INSERT INTO single_retry VALUES(1,?) ON CONFLICT(id) DO UPDATE SET deadline=max(deadline,excluded.deadline)",
            "remember":"INSERT OR REPLACE INTO single_note SELECT ?,?,?
                WHERE EXISTS(SELECT 1 FROM single_note WHERE id=?) OR (SELECT count(*) FROM single_note)<32",
            "forget":"DELETE FROM single_note WHERE id=?",
            "fork":"INSERT INTO single_turn(id,session,input,answer,status,at)
                SELECT lower(hex(randomblob(16))),?,input,answer,status,at FROM single_turn
                WHERE session=? AND n<=? AND status='succeeded' ORDER BY n",
            "title":"UPDATE single_session SET title=? WHERE id=?
                AND NOT EXISTS(SELECT 1 FROM single_turn WHERE session=?)",
            "begin":"INSERT INTO single_turn(id,session,request,input,status,at) VALUES(?,?,?,?,'running',?)",
            "finish":"UPDATE single_turn SET status=?,answer=? WHERE id=? AND status='running'"
        },
        "outcomes":{"succeeded":true,"interrupted":false,"failed":false,"cancelled":false},
        "pageLimit":100,"recent":60
    })
}

pub fn preferences() -> Value {
    json!({
        "schema":"CREATE TABLE IF NOT EXISTS agent_preferences(
            id TEXT NOT NULL,revision INTEGER NOT NULL,value TEXT NOT NULL,
            PRIMARY KEY(id,revision)) WITHOUT ROWID",
        "get":{
            "latest":"SELECT revision,value FROM agent_preferences WHERE id=? ORDER BY revision DESC LIMIT 1",
            "at":"SELECT revision,value FROM agent_preferences WHERE id=? AND revision=?"
        },
        "run":{"append":"INSERT INTO agent_preferences(id,revision,value) VALUES (?,?,?)"},
        "mutations":["value","rollback"],
        "valueBytes":65536,
    })
}

pub fn preference_http() -> Value {
    json!({
        "bodyBytes":66560,
        "methods":{"GET":"read","PUT":"write"},
        "status":{
            "invalid":400,"denied":403,"method":405,"unsupported":415,"required":428,
            "conflict":412,"large":413,"unchanged":304
        }
    })
}
