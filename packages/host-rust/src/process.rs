use super::*;
use command_group::CommandGroup;
use std::{
    io::Read,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

#[derive(Default)]
pub struct Outcome {
    pub stdout: String,
    pub stderr: String,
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
    fn parse(&mut self) {
        for line in self.stdout.lines() {
            let Ok(v) = serde_json::from_str::<Value>(line) else {
                continue;
            };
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
                Some("error" | "turn.failed") => {
                    self.error = Some("Worker reported an error".into())
                }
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
            let u = v.get("usage").unwrap_or(&v["message"]["usage"]);
            let input = u["input_tokens"].as_u64();
            let output = u["output_tokens"].as_u64();
            if input.is_some() || output.is_some() {
                self.usage = json!({"inputTokens":input,"outputTokens":output,"cacheTokens":u["cached_input_tokens"].as_u64().or(u["cache_read_input_tokens"].as_u64()),"costUsd":v["total_cost_usd"].as_f64().filter(|v|*v>=0.),"source":"worker_cli","reason":null});
            }
        }
    }
}

pub struct Active {
    pub ctx: Value,
    pub cancel: mpsc::Sender<()>,
    pub handle: thread::JoinHandle<Outcome>,
}

fn drain(mut pipe: impl Read + Send + 'static) -> thread::JoinHandle<io::Result<String>> {
    thread::spawn(move || {
        let mut bytes = vec![];
        pipe.read_to_end(&mut bytes)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })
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

impl Host {
    pub fn binary(&self, worker: &str) -> Option<PathBuf> {
        let cfg = &self.config["workers"][worker];
        if cfg["enabled"] == false {
            return None;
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
            let bin = self.binary(name);
            workers.push(json!({"name":name,"available":bin.is_some(),"version":null,"authStatus":"unknown","roles":CONTRACT["native"][name]["roles"],"supportsResume":bin.is_some(),"binaryPath":bin,"transport":"native-cli"}))
        }
        json!({"workers":workers})
    }
    pub fn command(&self, p: &Value, ctx: &Value, prompt: &str) -> Result<Command> {
        let worker = text(ctx, "worker")?;
        let bin = self.binary(worker).ok_or_else(|| {
            Failure(
                "WORKER_UNAVAILABLE",
                "Worker binary not found or disabled".into(),
            )
        })?;
        let mut cmd = if matches!(
            bin.extension().and_then(|s| s.to_str()),
            Some("js" | "mjs" | "cjs")
        ) {
            let mut c = Command::new(
                resolve("node").ok_or_else(|| unsupported("Missing Node for JS worker"))?,
            );
            c.arg(bin);
            c
        } else {
            Command::new(bin)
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
        let args = CONTRACT["native"][worker]["args"][mode][mask]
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
    mut cmd: Command,
    ctx: Value,
    prompt: String,
    timeout: Duration,
) -> io::Result<(u32, Active)> {
    let mut group = cmd.group();
    #[cfg(windows)]
    group.kill_on_drop(true).creation_flags(0x08000000);
    let mut child = group.spawn()?;
    let start = Instant::now();
    let pid = child.id();
    let mut stdin = child.inner().stdin.take().unwrap();
    let stdout = drain(child.inner().stdout.take().unwrap());
    let stderr = drain(child.inner().stderr.take().unwrap());
    let (cancel, rx) = mpsc::channel();
    let input = thread::spawn(move || stdin.write_all(prompt.as_bytes()));
    let handle = thread::spawn(move || {
        let mut out = Outcome::default();
        loop {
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
                out.error = Some("EXECUTION_TIMEOUT".into());
                break;
            }
            if !matches!(
                rx.recv_timeout(Duration::from_millis(10)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                out.cancelled = true;
                break;
            }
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
        if !matches!(input.join(), Ok(Ok(()))) && out.error.is_none() {
            out.error = Some("Worker stdin failed".into());
        }
        match (stdout.join(), stderr.join()) {
            (Ok(Ok(stdout)), Ok(Ok(stderr))) => {
                out.stdout = stdout;
                out.stderr = stderr;
                if out.error.is_none() && !out.cancelled {
                    out.parse();
                }
            }
            _ => out.error = Some("Worker output failed".into()),
        }
        if out.code != Some(0) && out.error.is_none() && !out.cancelled {
            out.error = Some("Worker exited unsuccessfully".into())
        }
        if out.output.is_empty() && out.status() == "SUCCEEDED" {
            out.error = Some("Worker returned no structured result".into())
        }
        out
    });
    Ok((
        pid,
        Active {
            ctx,
            cancel,
            handle,
        },
    ))
}
