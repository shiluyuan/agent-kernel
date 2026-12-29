//! Compile workspace queries from bounded shape facts. Neither raw search
//! strings nor the list of authorized session IDs enter the kernel.
use super::{Dialect, STATEMENTS};
use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::{Value, json};

const PREDICATES: [&str; 5] = [
    "COALESCE(v.starred,0)=1",
    "COALESCE(v.archived,0)=1",
    "a.attention>COALESCE(v.read_seq,0)",
    "s.active_lease IS NOT NULL",
    "a.pending<>'[]'",
];
const SEARCH: &str = "(LOWER(COALESCE(v.title,s.title)) LIKE ? ESCAPE '!' OR EXISTS (
      SELECT 1 FROM ak_host_v1_turns t WHERE t.owner_id=s.owner_id AND t.session_id=s.session_id
      AND LOWER(t.question) LIKE ? ESCAPE '!'))";
const DELTA: &str = " AND (a.changed>? OR v.changed>?)";

#[derive(Deserialize, Default)]
pub struct Listing {
    pub restricted: bool,
    pub filters: [Option<bool>; 5],
    pub grouped: Option<bool>,
    pub search: bool,
    pub changes: bool,
    pub cursor: bool,
}

impl Dialect {
    fn visibility(self, restricted: bool, alias: &str) -> String {
        if !restricted {
            return String::new();
        }
        let query = match self {
            Self::Postgres => "SELECT jsonb_array_elements_text(CAST(? AS JSONB))",
            Self::Sqlite => "SELECT value FROM json_each(?)",
        };
        format!(" AND {alias}session_id IN ({query})")
    }

    pub fn listing(self, options: Listing) -> Value {
        let plain = self.visibility(options.restricted, "");
        let revision = format!("SELECT MAX(n) AS n FROM (
            SELECT MAX(changed) AS n FROM ak_host_v1_activity WHERE owner_id=?{plain}
            UNION ALL SELECT MAX(changed) FROM ak_host_v1_views WHERE owner_id=? AND actor_id=?{plain}
            UNION ALL SELECT MAX(changed) FROM ak_host_v1_groups WHERE owner_id=? AND actor_id=?) AS changes");
        let mut tests = Vec::new();
        for (expr, flag) in PREDICATES.iter().zip(options.filters) {
            if let Some(value) = flag {
                tests.push(format!("{}({expr})", if value { "" } else { "NOT " }));
            }
        }
        if let Some(group) = options.grouped {
            tests.push(
                if group {
                    "v.group_id=?"
                } else {
                    "v.group_id IS NULL"
                }
                .into(),
            );
        }
        if options.search {
            tests.push(SEARCH.into());
        }
        // The exact v1 predicate text is also part of the opaque cursor hash.
        let filter = if tests.is_empty() {
            String::new()
        } else {
            format!(" AND {}", tests.join(" AND "))
        };
        let from = format!(
            "{}{}",
            STATEMENTS["directory.join"],
            self.visibility(options.restricted, "a.")
        );
        let mut sql = format!("{} {from}{filter}", STATEMENTS["directory.columns"]);
        let mut out = json!({"revision":self.bind(revision),"filter":filter});
        if options.changes {
            sql.push_str(DELTA);
            if !tests.is_empty() {
                out["removed"] = self
                    .bind(format!("SELECT a.session_id {from}{DELTA} LIMIT 1001"))
                    .into();
            }
        } else if options.cursor {
            out["edge"] = self
                .bind(format!(
                    "SELECT a.activity_at,a.session_id {from} AND a.page_key=?"
                ))
                .into();
            sql.push_str(" AND (a.activity_at<? OR (a.activity_at=? AND a.session_id>?))");
        }
        sql.push_str(" ORDER BY a.activity_at DESC,a.session_id LIMIT ?");
        out["page"] = self.bind(sql).into();
        out
    }

    pub fn scoped(self, pending: bool, single: bool, restricted: bool) -> String {
        let (mut sql, alias) = if pending {
            (
                "SELECT pending FROM ak_host_v1_activity WHERE owner_id=?".to_owned(),
                "",
            )
        } else {
            (
                "SELECT s.session_id FROM ak_host_v1_sessions s LEFT JOIN ak_host_v1_activity a
             ON s.owner_id=a.owner_id AND s.session_id=a.session_id WHERE s.owner_id=?"
                    .to_owned(),
                "s.",
            )
        };
        if single {
            sql.push_str(&format!(" AND {alias}session_id=?"));
        }
        sql.push_str(&self.visibility(restricted, alias));
        sql.push_str(if pending {
            " AND pending<>'[]' ORDER BY activity_at DESC,session_id"
        } else {
            " AND (a.through_seq IS NULL OR a.through_seq<>s.cursor_seq)"
        });
        self.bind(sql)
    }
}

fn edit(db: Dialect, mask: [bool; 4]) -> Value {
    let assignments: Vec<_> = ["starred", "archived", "group_id", "title"]
        .into_iter()
        .zip(mask)
        .filter(|(_, on)| *on)
        .map(|(key, _)| format!("{key}=?"))
        .collect();
    if assignments.is_empty() {
        return Value::Null;
    }
    db.bind(format!("UPDATE ak_host_v1_views SET revision=revision+1,changed=?,{} WHERE owner_id=? AND actor_id=? AND session_id=?",assignments.join(","))).into()
}

/// The whitelist is shared by history, revision pages and continuation.
/// Cast BIGINT on the public boundary only. Comparisons stay integer-valued.
pub(super) fn turn_fields(body: bool) -> String {
    STATEMENTS["turn.public"].replace("@answer", if body { ",t.answer" } else { "" })
}

/// A jump needs at most size - 1 neighbours on each side. Select the keys
/// first, rebalance a short side at either edge, then fetch answer bodies only
/// for the chosen page. A single database snapshot covers both cursor probes.
fn window(db: Dialect, arg: &Value) -> Result<Value> {
    let size = arg["size"]
        .as_u64()
        .filter(|n| (1..=100).contains(n))
        .context("window size")?;
    let mut visible = STATEMENTS["turn.window"].to_owned();
    if arg["search"] == true {
        visible.push_str(" AND LOWER(t.question) LIKE ? ESCAPE '!'");
    }
    let columns = turn_fields(arg["body"] == true);
    let selection = if arg["jump"] == true {
        let half = size / 2;
        format!("target AS (SELECT * FROM visible WHERE question_id=? LIMIT 1),
          older AS (SELECT * FROM visible WHERE anchor<(SELECT anchor FROM target)
                    ORDER BY anchor DESC LIMIT {size}),
          newer AS (SELECT * FROM visible WHERE anchor>(SELECT anchor FROM target)
                    ORDER BY anchor LIMIT {size}),
          candidates AS (SELECT * FROM older UNION ALL SELECT * FROM target UNION ALL SELECT * FROM newer),
          counts AS (SELECT (SELECT COUNT(*) FROM older) AS l,(SELECT COUNT(*) FROM newer) AS r),
          picked AS (SELECT * FROM candidates ORDER BY anchor LIMIT {size} OFFSET
            (SELECT CASE WHEN l+r+1<={size} OR l<={half} THEN 0
                         WHEN r<{size}-1-{half} THEN l+r+1-{size}
                         ELSE l-{half} END FROM counts))")
    } else {
        let (test, order) = if arg["forward"] == true {
            (">", "ASC")
        } else {
            ("<", "DESC")
        };
        format!(
            "picked AS (SELECT * FROM visible WHERE anchor{test}? ORDER BY anchor {order} LIMIT {size})"
        )
    };
    Ok(db
        .bind(format!(
            "WITH visible AS NOT MATERIALIZED ({visible}), {selection},
        edges AS (SELECT
          CASE WHEN EXISTS(SELECT 1 FROM visible WHERE anchor<(SELECT MIN(anchor) FROM picked))
               THEN (SELECT MIN(anchor) FROM picked) END AS previous,
          CASE WHEN EXISTS(SELECT 1 FROM visible WHERE anchor>(SELECT MAX(anchor) FROM picked))
               THEN (SELECT MAX(anchor) FROM picked) END AS following)
        SELECT {columns},e.previous,e.following FROM picked p
        JOIN ak_host_v1_turns t ON p.lease_key=t.lease_key CROSS JOIN edges e ORDER BY p.anchor"
        ))
        .into())
}

pub fn plan(db: Dialect, op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "listing" => db.listing(serde_json::from_value(arg)?),
        "edit" => edit(db, serde_json::from_value(arg["mask"].clone())?),
        "pending" | "missing" => {
            let single = arg["single"].as_bool().context("missing session scope")?;
            let restricted = arg["restricted"]
                .as_bool()
                .context("missing access scope")?;
            db.scoped(op == "pending", single, restricted).into()
        }
        "window" => window(db, &arg)?,
        _ => bail!("invalid workspace query"),
    })
}
