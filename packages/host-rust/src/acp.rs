use super::*;
use process::Outcome;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::{
    io::Read,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
        mpsc::SyncSender,
    },
};
use storage::Capture;

pub struct Channel {
    pub writer: SyncSender<Value>,
    session: OnceLock<String>,
    cancelled: AtomicBool,
}

impl Channel {
    pub fn new(writer: SyncSender<Value>) -> Self {
        Self {
            writer,
            session: OnceLock::new(),
            cancelled: AtomicBool::new(false),
        }
    }
    pub fn cancel(&self) -> bool {
        self.cancelled.store(true, Ordering::Release);
        self.session.get().is_some_and(|session|self.writer.try_send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":session}})).is_ok())
    }
    fn send(&self, frame: Value) -> io::Result<()> {
        self.writer
            .send(frame)
            .map_err(|_| io::ErrorKind::BrokenPipe.into())
    }
}

pub fn run(
    stdout: impl Read,
    channel: &Channel,
    path: PathBuf,
    ctx: &Value,
    mut prompt: String,
    tx: SyncSender<process::Progress>,
) -> io::Result<(Capture, Outcome)> {
    let mut log = io::BufWriter::new(fs::File::create_new(&path)?);
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut out = Outcome::default();
    let mut id = 1;
    let mut method = "initialize";
    let mut params = json!({"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true,"writeTextFile":ctx["mode"]=="workspace-write"}},"clientInfo":{"name":"zimo-host","version":env!("CARGO_PKG_VERSION")}});
    let mut reader = io::BufReader::new(stdout);
    let mut line = Vec::new();
    let mut exchange = || -> io::Result<()> {
        'exchange: loop {
            if channel.cancelled.load(Ordering::Acquire) {
                return Err(io::ErrorKind::Interrupted.into());
            }
            channel.send(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))?;
            if method == "session/prompt"
                && let Some(session) = &out.session
            {
                let _ = channel.session.set(session.clone());
            }
            let result = loop {
                if !read_frame(&mut reader, &mut line)? {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
                let frame: Value = serde_json::from_slice(&line)?;
                if frame["jsonrpc"] != "2.0" {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                // Avoid copying peer-supplied file contents and replayed session history into logs.
                let record = format!(
                    "{}\n",
                    json!({"id":frame["id"],"method":frame["method"],"request":method})
                );
                log.write_all(record.as_bytes())?;
                hash.update(record.as_bytes());
                size += record.len() as u64;
                if let Some(name) = frame["method"].as_str() {
                    let p = &frame["params"];
                    let current = !channel.cancelled.load(Ordering::Acquire)
                        && method == "session/prompt"
                        && p["sessionId"].as_str() == out.session.as_deref();
                    if let Some(peer_id) = frame.get("id") {
                        let mut decision = None;
                        let response = if current
                            && let Some(value) = peer_request(ctx, name, p, &mut decision)
                        {
                            json!({"jsonrpc":"2.0","id":peer_id,"result":value})
                        } else {
                            json!({"jsonrpc":"2.0","id":peer_id,"error":{"code":-32602,"message":"Denied ACP request"}})
                        };
                        if let Some(event) = decision {
                            let (ack, committed) = std::sync::mpsc::channel();
                            tx.send(process::Progress::Permission(event, ack))
                                .map_err(|_| io::ErrorKind::BrokenPipe)?;
                            if committed.recv().is_err() {
                                method = "permission audit";
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                            if channel.cancelled.load(Ordering::Acquire) {
                                return Err(io::ErrorKind::Interrupted.into());
                            }
                        }
                        channel.send(response)?;
                    } else if current && name == "session/update" {
                        let update = &p["update"];
                        if update["sessionUpdate"] == "agent_message_chunk"
                            && update["content"]["type"] == "text"
                            && let Some(text) = update["content"]["text"].as_str()
                        {
                            if out.output.len() + text.len() > MAX_FRAME {
                                return Err(io::ErrorKind::InvalidData.into());
                            }
                            out.output.push_str(text);
                            let _ = tx.try_send(process::Progress::Chunk(
                                text.chars().take(4096).collect(),
                            ));
                        }
                        if update["sessionUpdate"] == "usage_update"
                            || update.get("_meta").is_some()
                        {
                            usage::observe(&mut out.usage, update);
                        }
                    }
                    continue;
                }
                // Only a correlated rejection before the first prompt permits a fresh session.
                if matches!(method, "session/load" | "session/resume")
                    && frame["id"] == id
                    && frame["error"]["code"].is_i64()
                    && frame["error"]["message"].is_string()
                    && frame.get("result").is_none()
                    && !channel.cancelled.load(Ordering::Acquire)
                {
                    let (reply, response) = std::sync::mpsc::channel();
                    tx.send(process::Progress::ResumeFailed(reply))
                        .map_err(|_| io::ErrorKind::BrokenPipe)?;
                    prompt = response
                        .recv()
                        .map_err(|_| io::ErrorKind::PermissionDenied)?;
                    method = "session/new";
                    params = json!({"cwd":ctx["workspace"],"mcpServers":[]});
                    id += 1;
                    continue 'exchange;
                }
                if frame["id"] != id || frame.get("error").is_some() || !frame["result"].is_object()
                {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                break frame["result"].clone();
            };
            id += 1;
            match method {
                "initialize" => {
                    if result["protocolVersion"] != 1 {
                        return Err(io::ErrorKind::InvalidData.into());
                    }
                    params = json!({"cwd":ctx["workspace"],"mcpServers":[]});
                    method = "session/new";
                    if ctx["nativeSessionId"].is_string() {
                        let caps = &result["agentCapabilities"];
                        method = if caps["sessionCapabilities"]["resume"].is_object() {
                            "session/resume"
                        } else if caps["loadSession"] == true {
                            "session/load"
                        } else {
                            return Err(io::ErrorKind::Unsupported.into());
                        };
                        params["sessionId"] = ctx["nativeSessionId"].clone();
                    }
                }
                "session/prompt" => {
                    let stop = result["stopReason"]
                        .as_str()
                        .ok_or(io::ErrorKind::InvalidData)?;
                    out.stop_reason = Some(stop.into());
                    out.cancelled = stop == "cancelled";
                    out.code = Some(0);
                    if !out.cancelled
                        && !matches!(stop, "end_turn" | "max_tokens" | "max_turn_requests")
                    {
                        out.error = Some("ACP turn failed".into());
                    }
                    usage::observe(&mut out.usage, &result);
                    return Ok(());
                }
                _ => {
                    if method != "session/set_mode" {
                        if method != "session/new" {
                            let restored = result["configOptions"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .find(|opt| {
                                    opt["category"] == "model"
                                        || opt["id"]
                                            .as_str()
                                            .is_some_and(|s| s.to_lowercase().contains("model"))
                                })
                                .and_then(|opt| opt["currentValue"].as_str());
                            if result
                                .get("sessionId")
                                .is_some_and(|v| v != &ctx["nativeSessionId"])
                                || restored.is_some_and(|value| {
                                    ctx["model"].is_string() && ctx["model"] != value
                                })
                            {
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                        }
                        let session = if method == "session/new" {
                            if ctx["nativeSessionId"].is_string()
                                && result["sessionId"] == ctx["nativeSessionId"]
                            {
                                return Err(io::ErrorKind::PermissionDenied.into());
                            }
                            &result["sessionId"]
                        } else {
                            &ctx["nativeSessionId"]
                        };
                        out.session = Some(
                            session
                                .as_str()
                                .filter(|id| !id.is_empty())
                                .ok_or(io::ErrorKind::InvalidData)?
                                .into(),
                        );
                        let modes = &result["modes"];
                        if let Some(available) =
                            modes["availableModes"].as_array().filter(|a| !a.is_empty())
                        {
                            let safe = if ctx["mode"] == "read-only" && ctx["worker"] == "claude" {
                                &["default", "plan", "read-only", "ask", "architect"][..]
                            } else if ctx["mode"] == "read-only" {
                                &["plan", "read-only", "ask", "architect"][..]
                            } else {
                                &["acceptEdits", "workspace-write", "edit", "code", "default"][..]
                            };
                            let desired = safe
                                .iter()
                                .find(|s| available.iter().any(|m| m["id"] == **s))
                                .ok_or(io::ErrorKind::PermissionDenied)?;
                            if modes["currentModeId"] != *desired {
                                method = "session/set_mode";
                                params = json!({"sessionId":out.session,"modeId":desired});
                                continue;
                            }
                        }
                    }
                    method = "session/prompt";
                    params =
                        json!({"sessionId":out.session,"prompt":[{"type":"text","text":prompt}]});
                }
            }
        }
    };
    if let Err(err) = exchange() {
        out.error = Some(format!("ACP {method} failed: {:?}", err.kind()));
    }
    log.flush()?;
    Ok((
        Capture {
            path,
            size,
            sha: format!("{:x}", hash.finalize()),
        },
        out,
    ))
}

fn scoped(root: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty() || dunce::canonicalize(root).ok()? != root {
        return None;
    }
    let target = root.join(name);
    let rel = target.strip_prefix(root).ok()?;
    let mut path = root.to_owned();
    for component in rel.components() {
        let std::path::Component::Normal(part) = component else {
            return None;
        };
        path.push(storage::safe(part.to_str()?).ok()?);
        match path.symlink_metadata() {
            Ok(meta) if meta.is_symlink() || dunce::canonicalize(&path).ok()? != path => {
                return None;
            }
            Err(e) if e.kind() != io::ErrorKind::NotFound => return None,
            _ => (),
        }
    }
    Some(path)
}

fn permission(ctx: &Value, tool: &Value, paths: &[&str]) -> (bool, String) {
    static FORBIDDEN: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
        CONTRACT["acp"]["forbidden"]
            .as_array()
            .unwrap()
            .iter()
            .map(|pair| {
                (
                    Regex::new(&format!("(?i){}", pair[0].as_str().unwrap())).unwrap(),
                    pair[1].as_str().unwrap(),
                )
            })
            .collect()
    });
    let root = Path::new(ctx["workspace"].as_str().unwrap());
    for path in paths {
        if scoped(root, path).is_none() {
            return (false, format!("path_outside_workspace:{path}"));
        }
    }
    let kind = tool["kind"].as_str().unwrap_or("other");
    let raw = &tool["rawInput"];
    let title = tool["title"].as_str().unwrap_or_default();
    let mut commands = Vec::new();
    if let Some(command) = raw.as_str() {
        commands.push(command.to_owned());
    }
    for key in ["command", "cmd", "script", "shell_command", "args"] {
        if let Some(command) = raw[key].as_str() {
            commands.push(command.to_owned());
        }
        if let Some(args) = raw[key].as_array() {
            commands.push(
                args.iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(" "),
            );
        }
    }
    let descriptor = format!("{title} {}", commands.join(" "));
    for (pattern, reason) in FORBIDDEN.iter() {
        if pattern.is_match(&descriptor) {
            return (false, reason.to_string());
        }
    }
    if ctx["mode"] == "workspace-write" {
        return (true, format!("workspace_write_allowed:{kind}"));
    }
    if !raw["additionalPermissions"].is_null() {
        return (false, "read_only_rejected_additional_permissions".into());
    }
    if commands.is_empty() && matches!(kind, "read" | "think" | "fetch" | "search") {
        return (true, format!("read_only_allowed_kind:{kind}"));
    }
    // Only accept simple inspection commands until compound shell parsing has parity.
    if kind == "execute" && commands.len() == 1 {
        let cmd = &commands[0];
        if cmd.contains(['>', '<']) {
            return (false, "read_only_rejected_redirect".into());
        }
        let words = cmd.split_ascii_whitespace().collect::<Vec<_>>();
        let safe = match words.as_slice() {
            ["git" | "git.exe", "status"] => true,
            ["rg" | "rg.exe" | "grep", _, ..] => words[1..]
                .iter()
                .all(|w| !w.starts_with('-') && !w.contains("..") && !w.starts_with('/')),
            ["curl" | "curl.exe", args @ ..] => {
                args.last()
                    .is_some_and(|s| s.starts_with("https://") || s.starts_with("http://"))
                    && args[..args.len() - 1]
                        .iter()
                        .all(|s| s.starts_with('-') && s[1..].chars().all(|c| "sSLI".contains(c)))
            }
            _ => false,
        };
        if safe
            && cmd
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || " -_./:".contains(c))
        {
            return (true, "read_only_allowed_safe_execute".into());
        }
    }
    (false, format!("read_only_rejected_kind:{kind}"))
}

fn peer_request(
    ctx: &Value,
    method: &str,
    p: &Value,
    decision: &mut Option<Value>,
) -> Option<Value> {
    let root = Path::new(ctx["workspace"].as_str()?);
    if method == "session/request_permission" {
        let tool = &p["toolCall"];
        tool["toolCallId"].as_str()?;
        tool["kind"].as_str()?;
        let mut paths = tool["locations"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|loc| loc["path"].as_str())
            .collect::<Vec<_>>();
        for key in [
            "path",
            "file_path",
            "filePath",
            "target_path",
            "targetPath",
            "source_path",
            "dest_path",
            "cwd",
            "workdir",
            "directory",
            "dir",
        ] {
            if let Some(path) = tool["rawInput"][key].as_str() {
                paths.push(path);
            }
        }
        let (allowed, reason) = permission(ctx, tool, &paths);
        let options = p["options"].as_array()?;
        let mut ids = std::collections::HashSet::new();
        for option in options {
            if !ids.insert(option["optionId"].as_str()?) {
                return None;
            }
        }
        let kinds = if allowed {
            ["allow_once", "allow_always"]
        } else {
            ["reject_once", "reject_always"]
        };
        let selected = kinds.iter().find_map(|kind| {
            options
                .iter()
                .filter(|o| o["kind"] == *kind)
                .filter_map(|o| o["optionId"].as_str())
                .min_by_key(|s| s.to_lowercase().contains("cancel"))
        });
        let outcome = match selected {
            Some(id) => json!({"outcome":"selected","optionId":id}),
            None => json!({"outcome":"cancelled"}),
        };
        *decision = Some(
            json!({"worker":ctx["worker"],"role":ctx["role"],"mode":ctx["mode"],"sourceChannel":"request_permission",
            "allowed":allowed && selected.is_some(),"reason":reason,"kind":tool["kind"],"title":tool["title"],"paths":paths,
            "toolCallId":tool["toolCallId"],"selectedOptionId":selected,"selectedOutcome":outcome["outcome"]}),
        );
        return Some(json!({"outcome":outcome}));
    }
    let write = match method {
        "fs/write_text_file" => true,
        "fs/read_text_file" => false,
        _ => return None,
    };
    let name = p["path"].as_str()?;
    let target = scoped(root, name);
    let reason = if write && ctx["mode"] != "workspace-write" {
        Some("read_only_rejected_fs_write".to_owned())
    } else if target.is_none() {
        Some(format!("path_outside_workspace:{name}"))
    } else {
        None
    };
    if let Some(reason) = reason {
        *decision = Some(
            json!({"worker":ctx["worker"],"role":ctx["role"],"mode":ctx["mode"],"allowed":false,
            "reason":reason,"title":method,"paths":[name],"kind":if write{"edit"}else{"read"},"sourceChannel":if write{"fs_write"}else{"fs_read"}}),
        );
        return None;
    }
    let path = target?;
    if write {
        let content = p["content"].as_str()?;
        fs::create_dir_all(path.parent()?).ok()?;
        if scoped(root, name)? != path {
            return None;
        }
        // Replace the directory entry without modifying another hard link to the old file.
        let tmp = path.parent()?.join(id("acp"));
        let mut file = fs::File::create_new(&tmp).ok()?;
        let written = file.write_all(content.as_bytes());
        drop(file);
        if written.is_err() || fs::rename(&tmp, &path).is_err() {
            let _ = fs::remove_file(tmp);
            return None;
        }
        Some(json!({}))
    } else {
        if !path.is_file() {
            return None;
        }
        let mut content = fs::read_to_string(path).ok()?;
        if p["line"].is_number() || p["limit"].is_number() {
            let start = p["line"].as_u64().unwrap_or(1).saturating_sub(1) as usize;
            let limit = p["limit"].as_u64().unwrap_or(u64::MAX) as usize;
            content = content
                .lines()
                .skip(start)
                .take(limit)
                .collect::<Vec<_>>()
                .join("\n");
        }
        Some(json!({"content":content}))
    }
}
