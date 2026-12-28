use crate::{session::Session, wire};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::{Instant, sleep, timeout},
};

pub struct Pipes {
    pub input: ChildStdin,
    pub output: BufReader<ChildStdout>,
}
impl Pipes {
    pub async fn read(&mut self) -> Result<Value> {
        wire::read_frame(&mut self.output)
            .await?
            .context("backend closed its output")
    }
    pub async fn write(&mut self, value: Value) -> Result<()> {
        let mut buf = serde_json::to_vec(&value)?;
        ensure!(buf.len() <= wire::FRAME_LIMIT, "native frame too large");
        buf.push(b'\n');
        self.input.write_all(&buf).await?;
        self.input.flush().await?;
        Ok(())
    }
}
pub struct Managed {
    child: Child,
    pid: u32,
}
impl Managed {
    pub fn spawn(s: &Session, pooled: bool) -> Result<(Self, Pipes)> {
        let c = s.launch();
        let p = &c.program;
        let mut command = Command::new(&p.command);
        command
            .args(&p.args)
            .current_dir(&c.dir)
            .env_clear()
            .envs(&p.env);
        for key in &p.inherit_env {
            if let Some(v) = std::env::var_os(key) {
                command.env(key, v);
            }
        }
        // This transport control flag is never inherited from user configuration.
        if matches!(c.spec.backend.as_str(), "claude" | "dsh") {
            command.env_remove("AGENT_KERNEL_RUNTIME_POOL");
            if pooled {
                command.env("AGENT_KERNEL_RUNTIME_POOL", "1");
            }
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(unix)]
        command.process_group(0);
        let mut child = command
            .spawn()
            .context("failed to start configured backend")?;
        let pid = child.id().context("missing child pid")?;
        let pipes = Pipes {
            input: child.stdin.take().unwrap(),
            output: BufReader::new(child.stdout.take().unwrap()),
        };
        Ok((Self { child, pid }, pipes))
    }
    // Dropping the router closes stdin. Give a healthy SDK a short window to
    // flush durable writes and release session locks before group teardown.
    pub async fn drain(&mut self) -> bool {
        #[cfg(unix)]
        if let Ok(Ok(_)) = timeout(Duration::from_millis(1400), self.child.wait()).await
            && unsafe { libc::kill(-(self.pid as i32), 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
        {
            return true;
        }
        self.stop().await
    }
    pub fn identity(&self) -> Result<Value> {
        #[cfg(target_os = "linux")]
        {
            let stat = std::fs::read_to_string(format!("/proc/{}/stat", self.pid))?;
            let start = stat
                .rsplit_once(") ")
                .context("process stat")?
                .1
                .split_whitespace()
                .nth(19)
                .context("process start time")?;
            let boot = std::fs::read_to_string("/proc/sys/kernel/random/boot_id")?;
            Ok(json!({"pid":self.pid,"hostIdentity":boot.trim(),"startIdentity":start}))
        }
        #[cfg(not(target_os = "linux"))]
        {
            anyhow::bail!("verified process identity requires Linux")
        }
    }
    #[cfg(unix)]
    pub async fn stop(&mut self) -> bool {
        let group = -(self.pid as i32);
        for (signal, secs) in [(libc::SIGTERM, 1), (libc::SIGKILL, 2)] {
            // This group was created by Command::process_group(0) for this execution.
            unsafe {
                libc::kill(group, signal);
            }
            let deadline = Instant::now() + Duration::from_secs(secs);
            if timeout(
                deadline.saturating_duration_since(Instant::now()),
                self.child.wait(),
            )
            .await
            .is_err()
            {
                continue;
            }
            loop {
                #[cfg(target_os = "linux")]
                unsafe {
                    while libc::waitpid(group, std::ptr::null_mut(), libc::WNOHANG) > 0 {}
                }
                if unsafe { libc::kill(group, 0) } == -1
                    && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                {
                    return true;
                }
                if Instant::now() >= deadline {
                    break;
                }
                sleep(Duration::from_millis(25)).await;
            }
        }
        false
    }
    #[cfg(not(unix))]
    pub async fn stop(&mut self) -> bool {
        let _ = self.child.kill().await;
        false
    }
}
pub fn subreaper() -> Result<()> {
    #[cfg(target_os = "linux")]
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}
pub async fn run(s: Session) {
    run_in(s, None).await
}
pub(crate) async fn run_in(s: Session, target: Option<crate::server::Target>) {
    use crate::server::Target;
    let report_admission = matches!(&target, Some(Target::Server(m)) if m.report_admission);
    let mut admission = None;
    let mut lease = None;
    let mut process = None;
    let work = async {
        // Queueing participates in the same cancellation and deadline as
        // execution. The host can still ACK, cancel or disconnect while queued.
        let pool = match target {
            Some(Target::Fixed(pool)) => Some(pool),
            Some(Target::Server(manager)) => {
                let permit = manager.acquire(s.launch()).await?;
                let engine = permit.pool.clone();
                admission = Some(permit);
                engine
            }
            None => None,
        };
        let _relay = s
            .launch()
            .relay
            .as_ref()
            .map(|ep| ep.listen(s.clone()))
            .transpose()?;
        s.emit(
            "execution.prepared",
            json!({"backend":s.launch().spec.backend}),
        )
        .await?;
        if let Some(pool) = pool {
            let (ticket, rpc) = pool.open(&s)?;
            let identity = ticket.identity.clone();
            lease = Some(ticket);
            s.barrier("runtime.process_bound", identity).await?;
            s.emit(
                "capabilities.updated",
                json!({"enabled":s.launch().features}),
            )
            .await?;
            return match s.launch().spec.backend.as_str() {
                "codex" => crate::codex::run(&s, rpc).await,
                _ => crate::bridge::run(&s, rpc).await,
            };
        }
        let (child, pipes) = Managed::spawn(&s, false)?;
        process = Some(child);
        let id = process.as_ref().unwrap().identity()?;
        s.barrier("runtime.process_bound", id).await?;
        if s.launch().spec.backend != "acp-v1" {
            s.emit(
                "capabilities.updated",
                json!({"enabled":s.launch().features}),
            )
            .await?;
        }
        match s.launch().spec.backend.as_str() {
            "codex" => crate::codex::run(&s, crate::native::Native::new(pipes)).await,
            "dsh" | "claude" | "bridge-v1" => {
                crate::bridge::run(&s, crate::native::Native::new(pipes)).await
            }
            "acp-v1" => crate::acp::run(&s, pipes).await,
            #[cfg(feature = "acp-v2")]
            "acp-v2" => crate::acp2::run(&s, pipes).await,
            _ => anyhow::bail!("unsupported backend"),
        }
    };
    let mut admission_failure = None;
    let (outcome, reason) = tokio::select! {
        biased;
        _=s.cancelled()=>("cancelled",None),
        reason=crate::extension_store::wait_for_stop(s.launch())=>{
            s.cancel();
            match reason {Ok(())=>("cancelled",Some("extension_stopped".into())),Err(_)=>("interrupted",Some("extension_registry_unavailable".into()))}
        },
        reason = s.wait_for_ack_timeout() => ("interrupted",Some(reason)),
        result = timeout(Duration::from_secs(s.launch().timeout), work) => {
            if let Some(reason) = s.ack_timeout_reason() {
                ("interrupted", Some(reason))
            } else {
                match result {
                    Ok(Ok(outcome)) => (outcome,None),
                    Ok(Err(e)) => {
                        if report_admission && let Some(failure) = e.downcast_ref::<crate::server::AdmissionFailure>() {
                            admission_failure = Some(json!({"reason":failure.reason,"waitMs":failure.wait_ms}));
                        }
                        ("failed",Some(e.to_string()))
                    },
                    Err(_) => ("interrupted",Some("execution deadline exceeded".into())),
                }
            }
        }
    };
    if let Some(endpoint) = &s.launch().relay {
        endpoint.discard_unstarted();
    }
    let receipts = s.steering().lock().await.close();
    for receipt in receipts {
        let _ = s.emit("input.receipt", receipt).await;
    }
    let receipts = s.prompt_injection().lock().await.close();
    for receipt in receipts {
        let _ = s.emit("prompt.injection", receipt).await;
    }
    // Adapters only return a native outcome once the backend confirms it.
    if reason.is_none() && outcome != "cancelled" && s.input_accepted().await {
        let _ = s.emit("run.native_ended", json!({"outcome":outcome})).await;
    }
    s.expire().await;
    let clean = match process {
        Some(mut child) => child.stop().await,
        None => match lease {
            Some(l) => l.release(reason.is_some() || outcome == "cancelled").await,
            None => true,
        },
    };
    if let Some(permit) = admission {
        permit.finish(clean);
    }
    let mut result = json!({"outcome":if clean{outcome}else{"interrupted"},"cleanup":if clean{"confirmed"}else{"unconfirmed"}});
    if let Some(why) = reason {
        result["reason"] = json!(why.chars().take(400).collect::<String>());
    }
    if let Some(failure) = admission_failure {
        result["admission"] = failure;
    }
    let _ = s.emit("run.closed", result).await;
}
