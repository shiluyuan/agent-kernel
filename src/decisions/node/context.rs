//! Opaque history costs and the v1/v2 SQLite persistence contract.
//! One host transaction may include both these queries and a durable ACK.
use crate::policy::context::{context_append, context_reserve_summary};
use serde::Deserialize;
use serde_json::{Value, json};

pub fn statements() -> Value {
    json!({
        "schema":r#"
    CREATE TABLE IF NOT EXISTS agent_context_v1 (
      scope TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_context_v2 (
      scope TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, stamp TEXT NOT NULL,
      total INTEGER NOT NULL, memories TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_context_turn_v2 (
      scope TEXT NOT NULL, ordinal INTEGER NOT NULL, turn_id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(scope, ordinal), UNIQUE(scope, turn_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS agent_context_summary_v2 (
      scope TEXT PRIMARY KEY NOT NULL, signature TEXT NOT NULL, through INTEGER NOT NULL, payload TEXT NOT NULL
    );
  "#,
        "queries": {
            "lookup":r#"SELECT revision,stamp,total,memories,NULL AS payload FROM agent_context_v2 WHERE scope=?
                UNION ALL SELECT revision,NULL,NULL,NULL,payload FROM agent_context_v1 WHERE scope=? LIMIT 1"#,
            "removeLegacy":r#"DELETE FROM agent_context_v1 WHERE scope=?"#,
            "range":r#"SELECT count(*) AS n, group_concat(payload) AS items FROM (
    SELECT payload FROM agent_context_turn_v2
    WHERE scope=? AND ordinal>=? AND ordinal<? ORDER BY ordinal
  )"#,
            "byId":r#"SELECT payload FROM agent_context_turn_v2 WHERE scope=? AND turn_id=?"#,
            "insert":r#"INSERT INTO agent_context_turn_v2 VALUES(?,?,?,?)"#,
            "clear":r#"DELETE FROM agent_context_turn_v2 WHERE scope=?"#,
            "invalidate":r#"DELETE FROM agent_context_summary_v2 WHERE scope=?"#,
            "cached":r#"SELECT * FROM agent_context_summary_v2 WHERE scope=? AND signature=?"#,
            "checkpoint":r#"INSERT OR REPLACE INTO agent_context_summary_v2 VALUES(?,?,?,?)"#,
            "write":r#"INSERT INTO agent_context_v2 VALUES(?,?,?,?,?)
    ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision, stamp=excluded.stamp,
    total=excluded.total, memories=excluded.memories"#,
        }
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    max_bytes: usize,
    max_messages: usize,
    prior: u64,
    memories: usize,
    note_bytes: usize,
    title_bytes: usize,
    // Newest first. Reading stops when a single additional pair cannot fit.
    pairs: Vec<usize>,
    summary_bytes: Option<u64>,
    summarize: Option<bool>,
}

impl Window {
    fn suffix(&self, budget: usize, notes: usize, mut count: usize) -> Result<usize, &'static str> {
        let mut size = context_append(budget, self.max_messages, 0, 0, notes, count);
        if size == 0 {
            return Err("Selected context exceeds history budget");
        }
        let mut kept = 0;
        for &pair in &self.pairs {
            size = context_append(budget, self.max_messages, size, count, pair, 2);
            if size == 0 {
                break;
            }
            count += 2;
            kept += 1;
        }
        Ok(kept)
    }
    pub fn select(self) -> Result<Value, &'static str> {
        if self.prior < self.pairs.len() as u64 {
            return Err("Invalid context window");
        }
        let mut kept = self.suffix(self.max_bytes, self.note_bytes, self.memories)?;
        let summarize = self.summarize.is_some() && self.prior > kept as u64;
        if summarize {
            if self.summarize == Some(false) {
                return Err("Invalid summarizer");
            }
            let Some(summary) = self
                .summary_bytes
                .filter(|v| (3..=self.max_bytes as u64).contains(v))
            else {
                return Err("Invalid summaryBytes");
            };
            let budget = context_reserve_summary(self.max_bytes, summary as usize);
            let reserved = self
                .note_bytes
                .saturating_add(self.title_bytes)
                .saturating_add(usize::from(self.memories != 0));
            kept = self.suffix(budget, reserved, self.memories + 1)?;
        }
        let prefix = self.prior - kept as u64;
        Ok(json!({
            "messages":self.memories + usize::from(summarize) + kept*2,
            "keptTurns":kept,"omittedTurns":if summarize {0}else{prefix},
            "summarizedTurns":if summarize {prefix}else{0},"memories":self.memories
        }))
    }
}
