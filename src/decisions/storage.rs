//! Statement planning for caller-owned stores. Only a statement name, database
//! dialect and arity cross the adapter boundary. There is no SQL or value input.
//! SQLite and PostgreSQL use the same keys, lock order and cursor semantics.
pub mod directory;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::fmt::Write;
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

pub const CORE_SCHEMA: &str = include_str!("storage/core-schema.sql");
pub const ADD_LEASE_DURATION: &str = "ALTER TABLE ak_host_v1_sessions ADD COLUMN lease_ms BIGINT CHECK (lease_ms BETWEEN 1 AND 86400000)";
const WORKSPACE: &str = include_str!("storage/workspace-schema.sql");
const DEADLINE: &str = "touched + COALESCE(lease_ms, 0)";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Dialect {
    Sqlite,
    Postgres,
}

const SOURCES: &[&str] = &[
    include_str!("storage/session.sql"),
    include_str!("storage/workspace.sql"),
    include_str!("storage/inbox.sql"),
    include_str!("storage/supervisor.sql"),
    include_str!("storage/memory.sql"),
    include_str!("storage/results.sql"),
    include_str!("storage/outbox.sql"),
];

static STATEMENTS: LazyLock<BTreeMap<&str, &str>> = LazyLock::new(|| {
    let mut map = BTreeMap::new();
    for source in SOURCES {
        for entry in source.trim().split("-- ").filter(|s| !s.is_empty()) {
            let (name, sql) = entry.split_once('\n').expect("named SQL statement");
            assert!(
                map.insert(name.trim(), sql.trim()).is_none(),
                "duplicate statement {name}"
            );
        }
    }
    map
});

const FRAGMENTS: &[&str] = &[
    "directory.columns",
    "directory.join",
    "turn.window",
    "turn.public",
    "memory.selection",
    "injection.live",
];

impl Dialect {
    /// Only trusted catalog templates use this notation. Do not interpolate
    /// user values, quoted question marks or PostgreSQL JSON operators.
    fn bind(self, sql: String) -> String {
        if self == Self::Sqlite {
            return sql;
        }
        let mut parts = sql.split('?');
        let mut out = String::from(parts.next().unwrap_or_default());
        for (i, part) in parts.enumerate() {
            write!(out, "${}{part}", i + 1).unwrap();
        }
        out
    }

    /// Probe the catalog inside the migration transaction. PostgreSQL must
    /// acquire the advisory lock in a separate statement before the snapshot.
    pub fn setup(self) -> Value {
        match self {
            Self::Sqlite => json!({
                "write":"BEGIN IMMEDIATE", "read":"BEGIN",
                "init":"PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
                "catalog":"SELECT 'ak_host_v1_sessions' AS name, MAX(name='lease_ms') AS duration FROM pragma_table_info('ak_host_v1_sessions') HAVING COUNT(*)>0"
            }),
            Self::Postgres => json!({
                "write":"BEGIN ISOLATION LEVEL READ COMMITTED",
                "read":"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY",
                "lock":"SELECT pg_advisory_xact_lock(1634424947, 1)",
                "catalog":"SELECT c.relname AS name, EXISTS(
                     SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid=c.oid
                     AND a.attname='lease_ms' AND NOT a.attisdropped) AS duration
                     FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
                     WHERE n.nspname=current_schema() AND left(c.relname,11)='ak_host_v1_'"
            }),
        }
    }

    pub fn clock(self) -> &'static str {
        match self {
            Self::Sqlite => "CAST(unixepoch('subsec') * 1000 AS INTEGER)",
            Self::Postgres => "CAST(EXTRACT(EPOCH FROM clock_timestamp()) * 1000 AS BIGINT)",
        }
    }
    pub fn lock(self) -> &'static str {
        match self {
            Self::Sqlite => "",
            Self::Postgres => " FOR UPDATE",
        }
    }

    /// A PostgreSQL DDL no-op can still acquire an exclusive lock. The
    /// caller samples the catalog under the advisory transaction lock.
    pub fn migrations(self, existing: &[&str], missing_duration: bool) -> Vec<&'static str> {
        let names: BTreeSet<_> = existing.iter().copied().collect();
        let mut plan = Vec::new();
        if missing_duration {
            plan.push(ADD_LEASE_DURATION);
        }
        for sql in [CORE_SCHEMA, WORKSPACE]
            .into_iter()
            .flat_map(|s| s.split(';'))
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let name = sql
                .split_once("IF NOT EXISTS ")
                .expect("guarded migration")
                .1
                .split([' ', '(', '\n'])
                .next()
                .expect("schema name");
            if self == Self::Sqlite || !names.contains(name) {
                plan.push(sql);
            }
        }
        plan
    }

    /// A single variable list of positional parameters is allowed. Size is
    /// bounded before allocating, and zero-length IN lists are never valid.
    pub fn statement(self, name: &str, count: usize) -> Result<String> {
        ensure!(!FRAGMENTS.contains(&name), "incomplete query");
        let source = STATEMENTS.get(name).context("unknown store operation")?;
        let mut sql = source
            .replace("@live", STATEMENTS["injection.live"])
            .replace("@lock", self.lock())
            .replace("@clock", self.clock())
            .replace("@deadline", DEADLINE);
        if sql.contains("@public") {
            sql = sql.replace("@public", &directory::turn_fields(true));
        }
        if name == "directory.one" {
            sql = sql
                .replace("@columns", STATEMENTS["directory.columns"])
                .replace("@join", STATEMENTS["directory.join"]);
        }
        if sql.contains("@selection") {
            sql = sql.replace("@selection", STATEMENTS["memory.selection"]);
        }
        let arity = sql.matches('?').count();
        // Both streams are ordered. Batch at most 250 rows, with the
        // template defining the row width, never the caller.
        if matches!(name, "turn.details" | "event.append" | "outbox.enqueue") {
            ensure!(
                count.is_multiple_of(arity) && (1..=250).contains(&(count / arity)),
                "invalid row batch"
            );
            let (prefix, values) = sql.split_once("VALUES").context("row template")?;
            // Keep a trusted suffix such as `ON CONFLICT ...` after the
            // repeated VALUES rows. The old implementation repeated the
            // suffix for every row, which produced invalid SQL for idempotent
            // outbox inserts as soon as a commit contained more than one
            // event.
            let mut depth = 0usize;
            let mut quoted = false;
            let mut row_end = None;
            let mut chars = values.char_indices().peekable();
            while let Some((index, ch)) = chars.next() {
                if ch == '\'' {
                    // SQL escapes a quote by doubling it. Do not let a
                    // parenthesis inside a literal affect row matching.
                    if quoted && chars.peek().is_some_and(|(_, next)| *next == '\'') {
                        chars.next();
                    } else {
                        quoted = !quoted;
                    }
                    continue;
                }
                if quoted {
                    continue;
                }
                match ch {
                    '(' => depth += 1,
                    ')' => {
                        depth = depth.checked_sub(1).context("row template")?;
                        if depth == 0 {
                            row_end = Some(index + 1);
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let row_end = row_end.context("row template")?;
            let row = values[..row_end].trim();
            let suffix = values[row_end..].trim();
            let rows = std::iter::repeat_n(row, count / arity).collect::<Vec<_>>();
            return Ok(self.bind(format!(
                "{prefix}VALUES {}{}",
                rows.join(","),
                if suffix.is_empty() {
                    String::new()
                } else {
                    format!(" {suffix}")
                }
            )));
        }
        if sql.contains("?*") {
            ensure!((arity..=65535).contains(&count), "invalid list size");
            sql = sql.replace(
                "?*",
                &std::iter::repeat_n("?", count - arity + 1)
                    .collect::<Vec<_>>()
                    .join(","),
            );
        } else {
            ensure!(count == arity, "statement arity");
        }
        Ok(self.bind(sql))
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    let db = if arg["pg"] == true {
        Dialect::Postgres
    } else {
        Dialect::Sqlite
    };
    match op {
        "setup" => Ok(db.setup()),
        "migrate" => {
            let catalog = arg["catalog"].as_array().context("catalog")?;
            let mut existing = Vec::new();
            let mut missing = false;
            for entry in catalog {
                let name = entry["name"].as_str().context("catalog name")?;
                existing.push(name);
                if name == "ak_host_v1_sessions" {
                    missing = entry["duration"] == false || entry["duration"] == 0;
                }
            }
            Ok(json!(db.migrations(&existing, missing)))
        }
        "query" => {
            let key = arg["key"].as_str().context("statement name")?;
            let count = arg["count"].as_u64().context("arity")?.try_into()?;
            Ok(db.statement(key, count)?.into())
        }
        _ => directory::plan(db, op, arg),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Dialect::{Postgres, Sqlite};

    #[test]
    fn every_template_closes_and_binds_in_both_dialects() {
        for (name, template) in STATEMENTS.iter() {
            if FRAGMENTS.contains(name) {
                assert!(
                    Sqlite
                        .statement(name, template.matches('?').count())
                        .is_err()
                );
                continue;
            }
            let sql = template
                .replace("@selection", STATEMENTS["memory.selection"])
                .replace("@join", STATEMENTS["directory.join"])
                .replace("@columns", STATEMENTS["directory.columns"]);
            let arity = sql.matches('?').count();
            let local = Sqlite
                .statement(name, arity)
                .unwrap_or_else(|e| panic!("{name}: {e}"));
            let pg = Postgres.statement(name, arity).unwrap();
            assert!(!local.contains('@') && !pg.contains('@'), "{name}");
            assert_eq!(local.matches('?').count(), arity, "{name}");
            assert_eq!(pg.matches('$').count(), arity, "{name}");
            assert!(!pg.contains('?') && !local.contains("FOR UPDATE"));
            assert_eq!(pg.contains(" FOR UPDATE"), template.contains("@lock"));
            if arity > 0 {
                assert!(Sqlite.statement(name, arity - 1).is_err(), "{name}");
            }
        }
        let outbox_batch = Sqlite.statement("outbox.enqueue", 6 * 2).unwrap();
        assert_eq!(outbox_batch.matches("ON CONFLICT").count(), 1);
        assert_eq!(outbox_batch.matches("VALUES").count(), 1);
        let ready = call(
            "query",
            json!({"pg": false, "key": "outbox.ready", "count": 1}),
        )
        .unwrap()
        .as_str()
        .unwrap()
        .to_owned();
        assert!(ready.contains("ORDER BY owner_id,session_id,seq LIMIT ?"));
        assert!(Sqlite.statement("SELECT ?", 1).is_err());
        for db in [Sqlite, Postgres] {
            for (name, width) in [("event.append", 4), ("outbox.enqueue", 6)] {
                assert!(db.statement(name, width).is_ok());
                assert!(db.statement(name, width * 251).is_err());
                assert!(db.statement(name, width * 250).is_ok());
            }
        }
        assert!(Postgres.statement("turn.details", 501).is_err());
        assert!(Postgres.statement("turn.details", 3).is_err());
        assert!(
            Postgres
                .statement("turn.details", 500)
                .unwrap()
                .ends_with("($499,$500)")
        );
        let list = STATEMENTS.iter().find(|(_, s)| s.contains("?*")).unwrap().0;
        assert!(Postgres.statement(list, 65536).is_err());
        assert!(Postgres.statement(list, 12).unwrap().contains("$12"));
    }

    #[test]
    fn guarded_migrations_skip_existing_objects_and_upgrade_old_leases_once() {
        let all = Postgres.migrations(&[], false);
        let names = all
            .iter()
            .map(|sql| {
                sql.split_once("IF NOT EXISTS ")
                    .unwrap()
                    .1
                    .split([' ', '(', '\n'])
                    .next()
                    .unwrap()
            })
            .collect::<Vec<_>>();
        assert!(names.contains(&"ak_host_v1_sessions"));
        assert!(Postgres.migrations(&names, false).is_empty());
        assert_eq!(Postgres.migrations(&names, true), [ADD_LEASE_DURATION]);
        for (pg, duration) in [(true, json!(false)), (false, json!(0))] {
            let plan = call(
                "migrate",
                json!({"pg":pg,"catalog":[{"name":"ak_host_v1_sessions","duration":duration}]}),
            )
            .unwrap();
            assert_eq!(plan[0], ADD_LEASE_DURATION);
        }
    }

    #[test]
    fn directory_keeps_access_scoped_and_v1_filter_stable() {
        for op in ["pending", "missing"] {
            assert!(call(op, json!({"single":true})).is_err());
            let sql = call(op, json!({"pg":true,"single":true,"restricted":true})).unwrap();
            assert!(
                sql.as_str()
                    .unwrap()
                    .contains("jsonb_array_elements_text(CAST($3 AS JSONB))")
            );
        }
        let listing = |db: Dialect| {
            db.listing(directory::Listing {
                restricted: true,
                search: true,
                grouped: Some(true),
                cursor: true,
                ..Default::default()
            })
        };
        let pg = listing(Postgres);
        let local = listing(Sqlite);
        assert_eq!(pg["filter"], local["filter"]);
        assert!(pg["filter"].as_str().unwrap().contains("v.group_id=?"));
        assert!(pg["page"].as_str().unwrap().ends_with("LIMIT $10"));
        assert!(pg["edge"].as_str().unwrap().contains("page_key=$4"));
        assert!(local["page"].as_str().unwrap().contains("json_each(?)"));
    }
}
