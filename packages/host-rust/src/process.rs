use super::*;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use storage::Capture;

#[cfg(windows)]
pub use crate::windows_job::spawn_group;

#[cfg(unix)]
pub fn spawn_group(cmd: &mut Command) -> io::Result<command_group::GroupChild> {
    use command_group::CommandGroup;
    cmd.group_spawn()
}

// Keep Runner and bot credentials out of workers, Git helpers and integration checks.
pub fn child_command(binary: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(binary);
    for (key, _) in env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name == "ZIMO_LLM_API_KEY"
            || ["ZIMO_TELEGRAM_", "ZIMO_DINGTALK_", "ZIMO_QQ_"]
                .iter()
                .any(|prefix| name.starts_with(prefix))
        {
            cmd.env_remove(key);
        }
    }
    cmd
}

#[derive(Default)]
pub struct Outcome {
    pub verification: Option<Value>,
    pub forced: bool,
    pub stop_reason: Option<String>,
    pub logs: Option<(Capture, Capture)>,
    pub duration_ms: u64,
    pub output: String,
    pub session: Option<String>,
    pub code: Option<i32>,
    pub error: Option<String>,
    pub cancelled: bool,
    pub usage: Value,
}
impl Outcome {
    pub fn status(&self) -> &'static str {
        if self.cancelled {
            "CANCELLED"
        } else if self.code == Some(0) && self.error.is_none() {
            "SUCCEEDED"
        } else {
            "FAILED"
        }
    }
    fn parse(&mut self, v: &Value) {
        if let Some(s) = v["thread_id"]
            .as_str()
            .or(v["session_id"].as_str())
            .filter(|s| !s.is_empty())
        {
            self.session = Some(s.into());
        }
        match v["type"].as_str() {
            Some("item.completed") if v["item"]["type"] == "agent_message" => {
                if let Some(s) = v["item"]["text"].as_str() {
                    self.output = s.into()
                }
            }
            Some("error" | "turn.failed") => self.error = Some("Worker reported an error".into()),
            Some("result") if v["is_error"] == true => {
                self.error = Some("Worker reported an error".into())
            }
            Some("result") => {
                if let Some(s) = v["result"].as_str() {
                    self.output = s.into()
                }
            }
            Some("assistant" | "message" | "content_block_delta") => {
                let content = v["message"].get("content").unwrap_or(&v["content"]);
                if let Some(s) = v["delta"]["text"].as_str().or(content.as_str()) {
                    self.output.push_str(s)
                }
                if let Some(parts) = content.as_array() {
                    for part in parts {
                        if part["type"] == "text"
                            && let Some(s) = part["text"].as_str()
                        {
                            self.output.push_str(s)
                        }
                    }
                }
            }
            _ => (),
        }
        if self.output.len() > MAX_FRAME {
            self.output.clear();
            self.error = Some("Worker output exceeds 16 MiB".into());
        }
        usage::observe(&mut self.usage, v);
    }
}

pub enum Progress {
    Chunk(String),
    Permission(Value, mpsc::Sender<()>),
    ResumeFailed(mpsc::Sender<String>),
}
pub enum Control {
    Cancel(Duration),
    AcpDone,
}
pub struct Active {
    pub fallback: Option<Value>,
    pub ctx: Value,
    pub progress: mpsc::Receiver<Progress>,
    pub control: mpsc::Sender<Control>,
    pub cancel_ids: Vec<Value>,
    pub handle: thread::JoinHandle<Outcome>,
}

fn capture(
    pipe: impl Read,
    path: PathBuf,
    progress: Option<mpsc::SyncSender<Progress>>,
) -> io::Result<(Capture, Outcome)> {
    let mut dest = io::BufWriter::new(fs::File::create_new(&path)?);
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut out = Outcome::default();
    let mut reader = io::BufReader::new(pipe);
    let mut line = vec![];
    loop {
        let bytes = reader.fill_buf()?;
        if bytes.is_empty() {
            break;
        }
        dest.write_all(bytes)?;
        hash.update(bytes);
        size += bytes.len() as u64;
        if let Some(tx) = &progress
            && out.error.is_none()
        {
            for part in bytes.split_inclusive(|b| *b == b'\n') {
                if line.len() + part.len() > MAX_FRAME + usize::from(part.ends_with(b"\n")) {
                    out.error = Some("Worker frame exceeds 16 MiB".into());
                    line.clear();
                    break;
                }
                line.extend_from_slice(part);
                if part.ends_with(b"\n") {
                    if let Ok(v) = serde_json::from_slice::<Value>(&line) {
                        let prev = out.output.len();
                        out.parse(&v);
                        if out.error.is_some() {
                            line.clear();
                            break;
                        }
                        if let Some(delta) = out.output.get(prev..).filter(|s| !s.is_empty()) {
                            let mut chunk = json!(delta);
                            storage::redact(&mut chunk, 0);
                            // Keep draining both pipes even when the client stops reading progress.
                            let _ = tx.try_send(Progress::Chunk(
                                chunk.as_str().unwrap().chars().take(4096).collect(),
                            ));
                        }
                    }
                    line.clear();
                }
            }
        }
        let n = bytes.len();
        reader.consume(n);
    }
    if !line.is_empty()
        && let Ok(v) = serde_json::from_slice::<Value>(&line)
    {
        out.parse(&v);
    }
    dest.flush()?;
    Ok((
        Capture {
            path,
            sha: format!("{:x}", hash.finalize()),
            size,
        },
        out,
    ))
}

fn resolve(bin: &str) -> Option<PathBuf> {
    let path = Path::new(bin);
    if path.is_absolute() {
        return dunce::canonicalize(path).ok().filter(|p| p.is_file());
    }
    if path.components().count() != 1 {
        return None;
    }
    let name = if cfg!(windows) && path.extension().is_none() {
        format!("{bin}.exe")
    } else {
        bin.into()
    };
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|dir| dir.join(&name))
        .find(|p| p.is_file())
}

fn acp_script(worker: &str) -> Option<PathBuf> {
    let var = match worker {
        "codex" => "ZIMO_ACP_CODEX",
        "claude" => "ZIMO_ACP_CLAUDE",
        _ => return None,
    };
    let path = PathBuf::from(env::var_os(var)?);
    (path.is_absolute() && path.is_file()).then_some(path)
}

impl Host {
    pub fn transport(&self, worker: &str, targeted: bool) -> &'static str {
        if self.mock {
            return "mock";
        }
        if !targeted
            && self.config["workers"][worker]["preferAcp"] != false
            && (matches!(worker, "agy" | "grok") || acp_script(worker).is_some())
        {
            return "acp";
        }
        "native-cli"
    }
    pub fn binary(&self, worker: &str, transport: &str) -> Option<PathBuf> {
        let cfg = &self.config["workers"][worker];
        if cfg["enabled"] == false {
            return None;
        }
        if transport == "acp" && matches!(worker, "codex" | "claude") {
            return acp_script(worker);
        }
        let path = resolve(cfg["binaryPath"].as_str().unwrap_or(worker))?;
        if cfg!(windows)
            && !matches!(
                path.extension()?.to_str()?.to_ascii_lowercase().as_str(),
                "exe" | "js" | "mjs" | "cjs"
            )
        {
            return None;
        }
        Some(path)
    }
    pub fn workers(&self) -> Value {
        let mut workers = vec![];
        for name in ["agy", "codex", "claude", "grok"] {
            let transport = self.transport(name, false);
            let bin = self.binary(name, transport);
            workers.push(json!({"name":name,"available":bin.is_some(),"version":null,"authStatus":"unknown","roles":CONTRACT["native"][name]["roles"],"supportsResume":bin.is_some(),"binaryPath":bin,"transport":transport}))
        }
        json!({"workers":workers})
    }
    pub fn command(&self, p: &Value, ctx: &Value, prompt: &str) -> Result<Command> {
        let worker = text(ctx, "worker")?;
        let bin = self
            .binary(worker, text(ctx, "transport")?)
            .ok_or_else(|| {
                Failure(
                    "WORKER_UNAVAILABLE",
                    "Worker binary not found or disabled".into(),
                )
            })?;
        let mut cmd = if matches!(
            bin.extension().and_then(|s| s.to_str()),
            Some("js" | "mjs" | "cjs")
        ) {
            let mut c = child_command(
                env::var_os("ZIMO_NODE_EXECUTABLE")
                    .map(PathBuf::from)
                    .filter(|p| p.is_absolute())
                    .or_else(|| resolve("node"))
                    .ok_or_else(|| unsupported("Missing Node for JS worker"))?,
            );
            c.arg(bin);
            c
        } else {
            child_command(bin)
        };
        let ws = text(ctx, "workspace")?;
        let mode = text(ctx, "mode")?;
        let model = p["target"]["model"]
            .as_str()
            .or(self.config["workers"][worker]["defaultModel"].as_str());
        let effort = p["target"]["effort"].as_str();
        let session = ctx["nativeSessionId"].as_str();
        if session.is_some_and(|s| s.starts_with('-') || s.contains(['\r', '\n', '\0'])) {
            return Err(invalid("Unsafe native session identifier"));
        }
        let mask = model.is_some() as usize
            + 2 * effort.is_some() as usize
            + 4 * session.is_some() as usize;
        let args = match (ctx["transport"].as_str(), worker) {
            (Some("acp"), "codex" | "claude") => {
                if worker == "codex" {
                    cmd.env("INITIAL_AGENT_MODE", mode);
                    if let Some(model) = model {
                        let mut config = env::var("CODEX_CONFIG")
                            .ok()
                            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                            .filter(Value::is_object)
                            .unwrap_or_else(|| json!({}));
                        config["model"] = json!(model);
                        cmd.env("CODEX_CONFIG", config.to_string());
                    }
                }
                &CONTRACT["acp"]["node"]
            }
            (Some("acp"), "agy") => &CONTRACT["acp"]["agy"],
            (Some("acp"), "grok") => &CONTRACT["acp"]["grok"][model.is_some() as usize],
            _ => &CONTRACT["native"][worker]["args"][mode][mask],
        }
        .as_array()
        .ok_or_else(|| unsupported("Missing native CLI arguments"))?;
        for token in args {
            let arg = token.as_str().unwrap();
            match arg {
                "$last" => {
                    let dir = storage::directory(
                        &self.home,
                        &[
                            "artifacts",
                            text(ctx, "runId")?,
                            text(ctx, "taskId")?,
                            text(ctx, "dispatchId")?,
                        ],
                    )?;
                    cmd.arg(dir.join("last-message.txt"));
                }
                "$workspace" => {
                    cmd.arg(ws);
                }
                "$model" => {
                    cmd.arg(model.unwrap());
                }
                "$session" => {
                    cmd.arg(session.unwrap());
                }
                "$prompt" => {
                    if worker == "agy" && prompt.starts_with('-') {
                        return Err(invalid("Invalid positional argument"));
                    }
                    cmd.arg(prompt);
                }
                _ => {
                    cmd.arg(arg.replace("$effort", effort.unwrap_or_default()));
                }
            }
        }
        cmd.current_dir(ws)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(cmd)
    }
}

pub fn start(
    wake: Wake,
    dir: PathBuf,
    mut cmd: Command,
    ctx: Value,
    prompt: String,
    timeout: Duration,
) -> io::Result<(u32, Active)> {
    let dispatch = ctx["dispatchId"]
        .as_str()
        .ok_or(io::ErrorKind::InvalidInput)?
        .to_owned();
    let baseline = if ctx["mode"] == "workspace-write" {
        cmd.get_current_dir().and_then(worktree::Baseline::capture)
    } else {
        None
    };
    let mut child = spawn_group(&mut cmd)?;
    let start = Instant::now();
    let pid = child.id();
    let mut stdin = child.inner().stdin.take().unwrap();
    let (tx, progress) = mpsc::sync_channel(32);
    let stdout = child.inner().stdout.take().unwrap();
    let stderr = child.inner().stderr.take().unwrap();
    let stdout_path = dir.join("stdout.log");
    let is_acp = ctx["transport"] == "acp";
    let (control, rx) = mpsc::channel();
    let (stdout, input, channel) = if is_acp {
        let request = ctx.clone();
        let (writer, frames) = mpsc::sync_channel::<Value>(8);
        let channel = std::sync::Arc::new(acp::Channel::new(writer));
        let reader = channel.clone();
        let done = control.clone();
        (
            thread::spawn(move || {
                let result = acp::run(stdout, &reader, stdout_path, &request, prompt, tx);
                let _ = done.send(Control::AcpDone);
                result
            }),
            thread::spawn(move || {
                for frame in frames {
                    writeln!(stdin, "{frame}")?;
                    stdin.flush()?;
                }
                Ok::<_, io::Error>(())
            }),
            Some(channel),
        )
    } else {
        (
            thread::spawn(move || capture(stdout, stdout_path, Some(tx))),
            thread::spawn(move || stdin.write_all(prompt.as_bytes())),
            None,
        )
    };
    let stderr = thread::spawn(move || capture(stderr, dir.join("stderr.log"), None));
    let handle = thread::spawn(move || {
        let mut out = Outcome::default();
        loop {
            if is_acp && stdout.is_finished() {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    out.code = status.code();
                    break;
                }
                Ok(None) => (),
                Err(_) => {
                    out.error = Some("Worker wait failed".into());
                    break;
                }
            }
            if start.elapsed() >= timeout {
                if let Some(channel) = &channel {
                    channel.cancel();
                }
                out.error = Some("EXECUTION_TIMEOUT".into());
                break;
            }
            let grace = match rx.recv_timeout(Duration::from_millis(10)) {
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => Duration::ZERO,
                Ok(Control::AcpDone) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                Ok(Control::Cancel(grace)) => grace,
            };
            out.cancelled = true;
            let acknowledged = channel.as_ref().is_some_and(|channel| channel.cancel())
                && matches!(
                    rx.recv_timeout(grace.min(timeout.saturating_sub(start.elapsed()))),
                    Ok(Control::AcpDone)
                );
            out.forced = !acknowledged && !stdout.is_finished();
            break;
        }
        if out.error.is_some() || out.cancelled {
            let _ = child.kill();
            out.code = child.wait().ok().and_then(|s| s.code());
        }
        #[cfg(unix)]
        if out.error.is_none() && !out.cancelled && (!stdout.is_finished() || !stderr.is_finished())
        {
            // Descendants may still hold a pipe after the group leader exits.
            let _ = child.kill();
        }
        drop(child);
        drop(channel);
        if !matches!(input.join(), Ok(Ok(()))) && out.error.is_none() && !out.cancelled {
            out.error = Some("Worker stdin failed".into());
        }
        match (stdout.join(), stderr.join()) {
            (Ok(Ok((stdout, parsed))), Ok(Ok((stderr, _)))) => {
                out.logs = Some((stdout, stderr));
                out.output = parsed.output;
                out.session = parsed.session;
                out.usage = parsed.usage;
                if is_acp && out.error.is_none() && !out.cancelled {
                    out.code = parsed.code;
                    out.cancelled = parsed.cancelled;
                    out.stop_reason = parsed.stop_reason;
                }
                if out.error.is_none() && !out.cancelled {
                    out.error = parsed.error
                }
            }
            _ => out.error = Some("Worker output failed".into()),
        }
        out.duration_ms = start.elapsed().as_millis() as u64;
        if out.code != Some(0) && out.error.is_none() && !out.cancelled {
            out.error = Some(match out.code {
                Some(code) => format!("CLI exited with code {code}"),
                None => "CLI terminated without an exit code".into(),
            })
        }
        if !is_acp && out.output.is_empty() && out.status() == "SUCCEEDED" {
            out.error = Some("Worker returned no structured result".into())
        }
        out.verification = baseline.and_then(worktree::Baseline::verify);
        // Never block shutdown if the RPC queue is full. The loop also checks finished handles.
        let _ = wake.try_send(Input::Finished(dispatch));
        out
    });
    Ok((
        pid,
        Active {
            fallback: None,
            ctx,
            progress,
            control,
            cancel_ids: vec![],
            handle,
        },
    ))
}
