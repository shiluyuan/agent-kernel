//! Local load calibration only. Uses real Rust echo bridge processes and a
//! single Rust Host, never a provider. Run with -- <concurrency> <turns> <rounds>.
use agent_kernel::server::Limits;
use agent_kernel_host::{
    AgentApp, app::AppBuilder, definition::AgentDefinition, runtime::deployment, store::SqliteStore,
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::task::JoinSet;

async fn turn(app: Arc<AgentApp>, n: usize) -> Result<Duration> {
    let at = Instant::now();
    let tag = format!("echo-test-{n}");
    let run = app.start(&tag, "req", &tag).await?;
    ensure!(run.created, "duplicate run");
    let receipt = app.result(&run).await?;
    ensure!(
        receipt.status == "succeeded" && receipt.text == format!("echo {tag}"),
        "wrong outcome or cross-session response"
    );
    let page = app.events(&run, 0, Duration::ZERO).await?;
    ensure!(
        page.done
            && page.cursor == receipt.cursor
            && page
                .events
                .iter()
                .filter(|e| e["type"] == "run.status")
                .count()
                == 1,
        "missing receipt"
    );
    for (index, event) in page.events.iter().enumerate() {
        ensure!(
            event["sequence"] == index + 1
                && event["runId"] == run.run_id
                && event["sessionId"] == tag,
            "wrong routing"
        );
    }
    Ok(at.elapsed())
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    let args = std::env::args()
        .skip(1)
        .map(|a| a.parse())
        .collect::<Result<Vec<usize>, _>>()?;
    let [width, count, rounds] = args
        .try_into()
        .ok()
        .context("expected concurrency, turns and rounds")?;
    ensure!(
        (1..=100).contains(&width)
            && (width..=100000).contains(&count)
            && (1..=1000).contains(&rounds),
        "invalid load"
    );
    let tmp = tempfile::tempdir()?;
    let db = tmp.path().join("load.sqlite");
    let definition = AgentDefinition::load(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../examples/apps/hello"
    ))?;
    let (profile, config) = deployment::demo(&definition)?;
    let mut builder = AppBuilder::new(definition);
    builder.profile(profile)?;
    let limits = Limits {
        max_active: width,
        max_workers: width,
        ..Default::default()
    };
    let app = Arc::new(
        AgentApp::configured(
            builder.build()?,
            config,
            SqliteStore::open(&db).await?,
            "benchmark",
            limits,
        )
        .await?,
    );
    for round in 0..=rounds {
        let total = if round == 0 { width } else { count };
        let mut jobs = JoinSet::new();
        let mut latencies = Vec::with_capacity(total);
        let mut failed = std::collections::BTreeMap::new();
        let start = Instant::now();
        for i in 0..total {
            while jobs.len() >= width {
                collect(&mut jobs, &mut latencies, &mut failed).await?;
            }
            jobs.spawn(turn(app.clone(), round * count + i));
        }
        while !jobs.is_empty() {
            collect(&mut jobs, &mut latencies, &mut failed).await?;
        }
        latencies.sort_unstable();
        let pct = |p: usize| {
            latencies
                .get((latencies.len() * p).div_ceil(100).saturating_sub(1))
                .copied()
        };
        println!(
            "{}",
            json!({"concurrency":width,"round":round,"warmup":round==0,"ok":latencies.len(),"errors":failed,"p50ms":pct(50),"p95ms":pct(95),"p99ms":pct(99),"successPerSecond":latencies.len() as f64 / start.elapsed().as_secs_f64()})
        );
        if !failed.is_empty() {
            break;
        }
    }
    Arc::into_inner(app)
        .context("pending tasks")?
        .close()
        .await?;
    let conn = rusqlite::Connection::open(&db)?;
    let (total,success,idle):(usize,usize,usize)=conn.query_row(
        "SELECT COUNT(*),SUM(status='succeeded'),(SELECT COUNT(*) FROM ak_host_v1_sessions WHERE active_lease IS NULL) FROM ak_host_v1_runs",[],
        |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    ensure!(
        total == width + count * rounds && total == success && success == idle,
        "missing, failed or outstanding runs"
    );
    Ok(())
}

async fn collect(
    jobs: &mut JoinSet<Result<Duration>>,
    latencies: &mut Vec<u128>,
    errors: &mut std::collections::BTreeMap<String, usize>,
) -> Result<()> {
    match jobs.join_next().await.unwrap()? {
        Ok(elapsed) => latencies.push(elapsed.as_millis()),
        Err(e) => *errors.entry(e.to_string()).or_default() += 1,
    }
    Ok(())
}
