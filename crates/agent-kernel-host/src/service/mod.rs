//! Private local service, versioned independently of Worker JSON-RPC.
//! One process per trusted app/principal. Owner and executable paths never
//! come from a managed frame. Reconnect via the same store and request id.
use crate::{
    AgentApp,
    app::{AppBuilder, ToolSpec},
    definition::AgentDefinition,
    runtime::{
        Run,
        deployment::{self, Deployment},
    },
    store::SqliteStore,
};
use agent_kernel::{
    protocol::{FRAME_LIMIT, read_frame},
    server::Limits,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncWriteExt, BufReader},
    sync::{mpsc, oneshot},
    task::JoinSet,
    time::timeout,
};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hello {
    version: u32,
    #[serde(default)]
    tools: Vec<String>,
    #[serde(default)]
    hooks: Vec<String>,
}

#[derive(Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "method",
    content = "params",
    deny_unknown_fields
)]
enum Request {
    Preview {},
    Open {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "requestId")]
        request_id: String,
        input: String,
    },
    Watch {
        run: Run,
        after: u64,
    },
    Result {
        run: Run,
    },
    Control {
        run: Run,
        #[serde(rename = "commandId")]
        command_id: String,
        action: Value,
    },
}
async fn dispatch(app: &AgentApp, req: Request) -> Result<Value> {
    match req {
        Request::Preview {} => app.preview().await,
        Request::Open {
            session_id,
            request_id,
            input,
        } => Ok(json!(app.start(&session_id, &request_id, &input).await?)),
        Request::Watch { run, after } => Ok(json!(
            app.events(&run, after, Duration::from_secs(5)).await?
        )),
        Request::Result { run } => Ok(json!(app.result(&run).await?)),
        Request::Control {
            run,
            command_id,
            action,
        } => app.control(&run, &command_id, action).await,
    }
}
type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<Value>>>>;
#[derive(Clone)]
struct Link {
    out: mpsc::Sender<Vec<u8>>,
    pending: Pending,
}
impl Link {
    async fn send(&self, v: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&v)?;
        ensure!(bytes.len() <= FRAME_LIMIT, "FRAME_LIMIT");
        bytes.push(b'\n');
        timeout(Duration::from_secs(5), self.out.send(bytes))
            .await
            .context("managed output stalled")?
            .context("managed output closed")
    }
    async fn call(&self, kind: &str, name: &str, arguments: Value) -> Result<Value> {
        struct Cleanup(Pending, String);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                self.0.lock().unwrap().remove(&self.1);
            }
        }
        let id = format!("host:{}", Uuid::new_v4());
        let (tx, rx) = oneshot::channel();
        {
            let mut waiting = self.pending.lock().unwrap();
            ensure!(waiting.len() < 64, "TOOL_LIMIT");
            waiting.insert(id.clone(), tx);
        }
        let _cleanup = Cleanup(self.pending.clone(), id.clone());
        self.send(json!({"id":id,"method":"invoke","params":{"kind":kind,"name":name,"arguments":arguments}})).await?;
        let mut reply = timeout(Duration::from_secs(30), rx).await??;
        ensure!(
            reply.get("error").is_none() && reply.get("result").is_some(),
            "CALLBACK_REJECTED"
        );
        Ok(reply["result"].take())
    }
}
fn read_schema<'a>(
    config: &'a agent_kernel::config::Config,
    policy_ref: &str,
    name: &str,
) -> Result<&'a Value> {
    let policy = config.policies.get(policy_ref).context("POLICY_DENIED")?;
    let descriptor = policy.tool_descriptors.get(name).context("POLICY_DENIED")?;
    ensure!(
        descriptor
            .side_effects
            .as_deref()
            .is_some_and(|items| items == ["read"]),
        "POLICY_DENIED"
    );
    Ok(&policy
        .tools
        .get(name)
        .context("BINDING_MISSING")?
        .input_schema)
}

pub struct Options {
    pub root: PathBuf,
    pub db: PathBuf,
    pub deployment: Option<PathBuf>,
}

impl Options {
    async fn build(&self, hello: Hello, link: Option<Link>) -> Result<AgentApp> {
        ensure!(hello.version == 1, "VERSION_MISMATCH");
        let definition = AgentDefinition::load(&self.root)?;
        let mut builder = AppBuilder::new(definition.clone());
        let (profile, config, owner) = if let Some(path) = &self.deployment {
            let settings: Deployment = serde_json::from_reader(std::fs::File::open(path)?)?;
            let (profile, config) = settings.resolve(&definition)?;
            settings.bind_children(&mut builder, &definition, &profile)?;
            for skill in &settings.skills {
                builder.allow_skill(skill)?;
            }
            for name in hello.hooks {
                ensure!(settings.hooks.contains(&name), "POLICY_DENIED");
                let cb = link.clone().context("BINDING_MISSING")?;
                let key = name.clone();
                builder.hook(&name, move |args| {
                    let (name, link) = (key.clone(), cb.clone());
                    async move { link.call("hook", &name, args).await }
                })?;
            }
            for name in hello.tools {
                ensure!(settings.tools.contains(&name), "POLICY_DENIED");
                let cb = link.clone().context("BINDING_MISSING")?;
                let key = name.clone();
                let handler = move |args| {
                    let (name, link) = (key.clone(), cb.clone());
                    async move { link.call("tool", &name, args).await }
                };
                let mut spec = ToolSpec::read_only(&name);
                spec.input_schema = read_schema(&config, &settings.policy_ref, &name)?.clone();
                // A secondary engine cannot reinterpret the same callback as
                // a write or weaken its input schema.
                for child in definition
                    .manifest()
                    .delegation
                    .iter()
                    .flat_map(|d| &d.children)
                {
                    if !child.tools.contains(&name) {
                        continue;
                    }
                    if let Some(other) = settings
                        .child_profiles
                        .iter()
                        .find(|p| Some(&p.id) == child.profile_ref.as_ref())
                    {
                        ensure!(
                            read_schema(&config, &other.policy_ref, &name)? == &spec.input_schema,
                            "POLICY_DENIED"
                        );
                    }
                }
                if let Some(server) = settings.mcp_tools.get(&name) {
                    builder.mcp_tool(server, spec, handler)?;
                } else {
                    builder.tool(spec, handler)?;
                }
            }
            (profile, config, settings.owner)
        } else {
            ensure!(
                hello.tools.is_empty() && hello.hooks.is_empty(),
                "POLICY_DENIED"
            );
            let (profile, config) = deployment::demo(&definition)?;
            (profile, config, "demo".to_owned())
        };
        builder.profile(profile)?;
        let app = builder.build()?;
        let store = SqliteStore::open(&self.db).await?;
        AgentApp::configured(app, config, store, &owner, Limits::default()).await
    }

    pub async fn standalone(&self) -> Result<AgentApp> {
        self.build(
            Hello {
                version: 1,
                tools: vec![],
                hooks: vec![],
            },
            None,
        )
        .await
    }
}
fn error(id: &str, e: &anyhow::Error) -> Value {
    let message = e.to_string();
    let code = message.split([' ', ':']).next().unwrap_or("");
    let safe = match code {
        "CONFLICT"
        | "REQUEST_CONFLICT"
        | "BUSY"
        | "BAD_CURSOR"
        | "BAD_CURSOR_OR_RUN"
        | "VERSION_MISMATCH"
        | "POLICY_DENIED"
        | "INVALID_INPUT"
        | "PROFILE_REVISION_CHANGED"
        | "BINDING_MISSING"
        | "DENIED"
        | "PROFILE_MISMATCH"
        | "INVALID_ACTION"
        | "BACKPRESSURE"
        | "INSUFFICIENT_CAPACITY"
        | "HOOK_DENIED"
        | "APPROVAL_REQUIRED"
        | "NOT_FOUND"
        | "NOT_ACTIVE"
        | "INVALID_REQUEST"
        | "UNSUPPORTED_ACTION"
        | "INVALID_DEFINITION"
        | "DRAINING"
        | "ANSWER_LIMIT"
        | "STALE_LEASE"
        | "HOOK_INVALID"
        | "SKILL_DEPENDENCY_MISSING"
        | "PREVIEW_DENIED"
        | "unsupported_capability"
        | "policy_denied"
        | "probe_required"
        | "revision_changed" => code,
        _ => "HOST_ERROR",
    };
    json!({"id":id,"error":{"code":safe}})
}

struct Session {
    link: Link,
    app: Option<Arc<AgentApp>>,
    tasks: JoinSet<Result<()>>,
    ids: HashSet<String>,
}

impl Session {
    async fn initialize(&mut self, options: &Options, mut frame: Value) -> Result<Value> {
        ensure!(
            frame["method"] == "initialize" && frame.as_object().is_some_and(|m| m.len() == 2),
            "VERSION_MISMATCH"
        );
        let hello = serde_json::from_value(frame["params"].take()).context("INVALID_REQUEST")?;
        let host = options.build(hello, Some(self.link.clone())).await?;
        let response = json!({"version":1,"appDigest":host.definition().app_digest(),"features":["watch","control","invoke"]});
        self.app = Some(Arc::new(host));
        Ok(response)
    }

    fn answer(&self, id: &str, frame: Value) -> Result<()> {
        ensure!(
            self.app.is_some()
                && id.starts_with("host:")
                && frame.as_object().is_some_and(|m| m.len() == 2)
                && (frame.get("result").is_some()
                    || frame["error"] == json!({"code":"CALLBACK_FAILED"})),
            "invalid callback response"
        );
        // A valid late reply after a timeout cannot revive the handler.
        if let Some(sender) = self.link.pending.lock().unwrap().remove(id) {
            let _ = sender.send(frame);
        }
        Ok(())
    }

    async fn process(&mut self, options: &Options) -> Result<()> {
        let mut input = BufReader::new(tokio::io::stdin());
        loop {
            // Keep this read alive when a different in-flight request finishes.
            let read = read_frame(&mut input);
            tokio::pin!(read);
            let mut frame = loop {
                tokio::select! {
                    biased;
                    _ = self.link.out.closed() => bail!("managed output failed"),
                    Some(outcome) = self.tasks.join_next() => outcome??,
                    packet = &mut read => break match packet? {
                        Some(value) => value,
                        None => return Ok(()),
                    },
                }
            };
            let id = frame["id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
                .context("invalid frame id")?
                .to_owned();
            if frame.get("method").is_none() {
                self.answer(&id, frame)?;
                continue;
            }
            ensure!(
                !id.starts_with("host:") && self.ids.len() < 65536 && self.ids.insert(id.clone()),
                "invalid or duplicate id"
            );
            frame.as_object_mut().context("invalid frame")?.remove("id");
            let Some(app) = &self.app else {
                match self.initialize(options, frame).await {
                    Ok(value) => self.link.send(json!({"id":id,"result":value})).await?,
                    Err(e) => {
                        self.link.send(error(&id, &e)).await?;
                        return Ok(());
                    }
                }
                continue;
            };
            // Reserve eight requests for controls even when every watcher
            // is waiting for the same slow engine.
            let capacity = if frame["method"] == "control" { 72 } else { 64 };
            if self.tasks.len() >= capacity {
                self.link.send(error(&id, &anyhow!("BACKPRESSURE"))).await?;
                continue;
            }
            let host = app.clone();
            let link = self.link.clone();
            self.tasks.spawn(async move {
                let response = match serde_json::from_value(frame) {
                    Ok(req) => dispatch(&host, req).await,
                    Err(_) => Err(anyhow!("INVALID_REQUEST")),
                };
                link.send(match response {
                    Ok(result) => json!({"id":id,"result":result}),
                    Err(e) => error(&id, &e),
                })
                .await
            });
        }
    }
}

pub async fn serve(options: Options) -> Result<()> {
    serve_until(options, std::future::pending()).await
}

pub async fn serve_until(
    options: Options,
    stop: impl std::future::Future<Output = ()>,
) -> Result<()> {
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(16);
    let writer = tokio::spawn(async move {
        let mut out = tokio::io::stdout();
        while let Some(packet) = rx.recv().await {
            timeout(Duration::from_secs(5), async {
                out.write_all(&packet).await?;
                out.flush().await
            })
            .await??;
        }
        Ok::<_, anyhow::Error>(())
    });
    let mut session = Session {
        link: Link {
            out: tx,
            pending: Default::default(),
        },
        app: None,
        ids: HashSet::new(),
        tasks: JoinSet::new(),
    };
    let result = tokio::select! {
        r = session.process(&options) => r,
        _ = stop => Ok(()),
    };
    session.link.pending.lock().unwrap().clear();
    session.tasks.shutdown().await;
    if let Some(host) = session.app.take() {
        let host = Arc::try_unwrap(host).map_err(|_| anyhow!("busy Host"))?;
        host.close().await?;
    }
    drop(session);
    timeout(Duration::from_secs(5), writer).await???;
    result
}
